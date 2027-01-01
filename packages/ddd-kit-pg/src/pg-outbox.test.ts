import {
	createDomainEvent,
	type DomainEvent,
	type EventCommitCandidate,
	type FailedOutboxDelivery,
	OutboxDispatcher,
	type OutboxDispatcherObservers,
	type OutboxPostponement,
	type OutboxWriter,
} from "@shirudo/ddd-kit";
import { createOutboxContractTests } from "@shirudo/ddd-kit/testing";
import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vite-plus/test";
import {
	type IsolatedSchema,
	openIsolatedSchema,
} from "../test/isolated-schema";
import { PgEventDecodeError } from "./pg-errors";
import type { PgEventCodec } from "./pg-event-codec";
import {
	PgOutbox,
	type PgOutboxCodecOptions,
	type PgOutboxOptions,
} from "./pg-outbox";
import type { PgPollPool } from "./pg-pool-executor";
import { fromPg, type PgQueryExecutor } from "./pg-query-executor";
import { PgTransactionScope } from "./pg-transaction-scope";

type ThingHappened = DomainEvent<"ThingHappened", unknown>;

const ATTEMPT_CEILING = 3;
const ROLLBACK = new Error("the contract suite asked for a rollback");

function eventNamed(eventId: string, payload: unknown = {}): ThingHappened {
	return createDomainEvent("ThingHappened", payload, { eventId });
}

function candidate(
	event: ThingHappened,
	aggregateVersion = 1,
	aggregateId = "a-1",
): EventCommitCandidate<ThingHappened> {
	return {
		event,
		source: { aggregateType: "Thing", aggregateId },
		position: { aggregateVersion, commitSequence: 0, commitSize: 1 },
	};
}

async function openOutbox({
	defaultTransactionIsolation,
	...options
}: {
	claim?: { leaseMs: number };
	defaultTransactionIsolation?: string;
} & PgOutboxCodecOptions<ThingHappened> = {}) {
	const database = await openIsolatedSchema({ defaultTransactionIsolation });
	await database.applySql("outbox.sql");
	const scope = new PgTransactionScope(database.pool);
	const outbox = new PgOutbox<ThingHappened>({
		pool: database.pool,
		maxDeliveryAttempts: ATTEMPT_CEILING,
		...options,
	});
	return {
		database,
		scope,
		outbox,
		add: (candidates: ReadonlyArray<EventCommitCandidate<ThingHappened>>) =>
			scope.transactional((tx) => outbox.add(candidates, tx)),
		teardown: database.teardown,
	};
}

function failedWithoutDelay(message: string): FailedOutboxDelivery {
	return { error: new Error(message), redeliveryDelayMs: 0 };
}

/** The codec of an application that cannot read the events with these ids. */
function codecWithout(...unreadable: string[]): PgEventCodec<ThingHappened> {
	return {
		encode: (event) => event,
		decode: (stored) => {
			if (unreadable.includes(stored.eventId)) {
				throw new Error("unknown schema version");
			}
			return stored as ThingHappened;
		},
	};
}

/** Calls `beforeRead` on the connection of a claim before each read of records. */
function poolThatObservesReads(
	pool: Pool,
	beforeRead: (client: PoolClient) => Promise<void>,
): PgPollPool {
	const connect = async () => {
		const client = await pool.connect();
		return new Proxy(client, {
			get(target, property) {
				if (property === "query") {
					return async (text: string, values?: unknown[]) => {
						if (String(text).includes("SKIP LOCKED")) await beforeRead(target);
						return target.query(text, values);
					};
				}
				const value = Reflect.get(target, property);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	};
	return {
		query: pool.query.bind(pool),
		connect: connect as PgPollPool["connect"],
	};
}

const idsOf = (records: ReadonlyArray<{ readonly dispatchId: string }>) =>
	records.map(({ dispatchId }) => dispatchId);

async function claimOne(outbox: PgOutbox<ThingHappened>) {
	const [record] = await outbox.getPending(1);
	if (!record) throw new Error("The outbox holds no record to claim");
	return record;
}

describe.each([
	["without claiming", undefined],
	["with claiming", { leaseMs: 60_000 }],
])("PgOutbox contract suite %s", (_name, claim) => {
	const tests = createOutboxContractTests<ThingHappened>({
		createEnvironment: async () => {
			const { database, scope, outbox, teardown } = await openOutbox({
				claim,
			});
			const rolledBack = (write: (tx: PgQueryExecutor) => Promise<void>) =>
				scope
					.transactional(async (tx) => {
						await write(tx);
						throw ROLLBACK;
					})
					.catch((error: unknown) => {
						if (error !== ROLLBACK) throw error;
					});
			return {
				outbox,
				addCommitted: (events) =>
					scope.transactional((tx) => outbox.add(events, tx)),
				addRolledBack: (events) => rolledBack((tx) => outbox.add(events, tx)),
				endEventSourcesCommitted: (sources) =>
					scope.transactional((tx) => outbox.endEventSources(sources, tx)),
				endEventSourcesRolledBack: (sources) =>
					rolledBack((tx) => outbox.endEventSources(sources, tx)),
				expireClaims: async () => {
					await database.pool.query(
						"UPDATE ddd_kit_outbox SET claimed_until = NULL",
					);
				},
				teardown,
			};
		},
		createEvent: (seed) => eventNamed(`event-${seed}`, { seed }),
		failuresToDeadLetter: ATTEMPT_CEILING,
		dedupesOnEventId: true,
		providesRolledBackAdds: true,
		providesRolledBackEnds: true,
		claimsOnGetPending: claim !== undefined,
		providesClaimExpiry: true,
	});

	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("runs with zero skips", () => {
		expect(tests.filter((test) => test.skipped)).toEqual([]);
	});
});

describe("PgOutbox", () => {
	it("rejects a payload that JSON does not keep and writes nothing", async () => {
		const { add, outbox, teardown } = await openOutbox();

		await expect(
			add([candidate(eventNamed("event-1", { at: new Date(0) }))]),
		).rejects.toThrow(/payload: \$\.at is not JSON-safe/);

		expect(await outbox.getPending()).toEqual([]);
		await teardown();
	});

	it("maps a payload with the codec on the write and on the read", async () => {
		const at = new Date("2026-01-05T10:20:30.456Z");
		const { add, database, outbox, teardown } = await openOutbox({
			codec: {
				encode: (event) => ({
					...event,
					payload: { at: (event.payload as { at: Date }).at.toISOString() },
				}),
				decode: (stored) => ({
					...stored,
					type: "ThingHappened",
					payload: { at: new Date((stored.payload as { at: string }).at) },
				}),
			},
			onUndecodableEvent: () => {},
		});

		await add([candidate(eventNamed("event-1", { at }))]);

		const [record] = await outbox.getPending();
		expect(record?.event.payload).toEqual({ at });
		const { rows } = await database.pool.query(
			"SELECT payload FROM ddd_kit_outbox",
		);
		expect(rows[0].payload).toEqual({ at: at.toISOString() });
		await teardown();
	});

	describe.each([
		["without claiming", undefined],
		["with claiming", { leaseMs: 60_000 }],
	])("an event that the codec cannot decode, %s", (_name, claim) => {
		it("holds back only itself and the later events of its source", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim,
				codec: codecWithout("a-2"),
				onUndecodableEvent: () => {},
			});
			await add([candidate(eventNamed("a-1"), 1, "a")]);
			await add([candidate(eventNamed("a-2"), 2, "a")]);
			await add([candidate(eventNamed("b-1"), 1, "b")]);
			await add([candidate(eventNamed("a-3"), 3, "a")]);

			expect(idsOf(await outbox.getPending(10))).toEqual(["a-1", "b-1"]);
			await outbox.markDispatched(["a-1", "b-1"]);
			await add([candidate(eventNamed("b-2"), 2, "b")]);

			expect(idsOf(await outbox.getPending(10))).toEqual(["b-2"]);
			await teardown();
		});

		it("does not count against the limit of the poll", async () => {
			const unreadable = Array.from({ length: 9 }, (_, i) => `bad-${i}`);
			const { add, outbox, teardown } = await openOutbox({
				claim,
				codec: codecWithout(...unreadable),
				onUndecodableEvent: () => {},
			});
			for (const id of [...unreadable, "good-1", "good-2", "good-3"]) {
				await add([candidate(eventNamed(id), 1, id)]);
			}

			expect(idsOf(await outbox.getPending(2))).toEqual(["good-1", "good-2"]);
			await outbox.markDispatched(["good-1", "good-2"]);
			expect(idsOf(await outbox.getPending(2))).toEqual(["good-3"]);
			await teardown();
		});

		it("is reported by each poll, with the failure of the codec", async () => {
			const reported: PgEventDecodeError[] = [];
			const { add, outbox, teardown } = await openOutbox({
				claim,
				codec: codecWithout("a-1"),
				onUndecodableEvent: (error) => reported.push(error),
			});
			await add([candidate(eventNamed("a-1"), 1, "a")]);
			await add([candidate(eventNamed("b-1"), 1, "b")]);

			await outbox.getPending(10);
			await outbox.getPending(10);

			expect(reported).toHaveLength(2);
			expect(reported[0]).toBeInstanceOf(PgEventDecodeError);
			for (const error of reported) {
				expect(error).toMatchObject({
					code: "PG_EVENT_DECODE_FAILED",
					eventId: "a-1",
					identity: { aggregateType: "Thing", aggregateId: "a" },
					cause: { message: "unknown schema version" },
				});
			}
			await teardown();
		});

		it("is reported to options that are a class instance, on that instance", async () => {
			const { database, scope, teardown } = await openOutbox();
			class AlertingOptions {
				readonly pool = database.pool;
				readonly codec = codecWithout("a-1");
				readonly reported: string[] = [];
				onUndecodableEvent({ eventId }: PgEventDecodeError): void {
					this.reported.push(eventId);
				}
			}
			const options = new AlertingOptions();
			const outbox = new PgOutbox<ThingHappened>(options);
			await scope.transactional((tx) =>
				outbox.add([candidate(eventNamed("a-1"), 1, "a")], tx),
			);

			await outbox.getPending(10);

			expect(options.reported).toEqual(["a-1"]);
			await teardown();
		});

		it.each([
			[
				"throws",
				() => {
					throw new Error("the alert failed");
				},
			],
			["rejects", () => Promise.reject(new Error("the alert failed"))],
		])(
			"does not stop the poll when its report %s",
			async (_failure, onUndecodableEvent) => {
				const { add, outbox, teardown } = await openOutbox({
					claim,
					codec: codecWithout("a-1"),
					onUndecodableEvent,
				});
				await add([candidate(eventNamed("a-1"), 1, "a")]);
				await add([candidate(eventNamed("b-1"), 1, "b")]);

				expect(idsOf(await outbox.getPending(10))).toEqual(["b-1"]);
				await teardown();
			},
		);

		it("is reported by a poll that its caller aborts, and that poll reads no further", async () => {
			const caller = new AbortController();
			const reported: string[] = [];
			const decoded: string[] = [];
			const { add, outbox, teardown } = await openOutbox({
				claim,
				codec: {
					encode: (event) => event,
					decode: (stored) => {
						decoded.push(stored.eventId);
						caller.abort(new Error("the dispatcher stops"));
						throw new Error("unknown schema version");
					},
				},
				onUndecodableEvent: ({ eventId }) => reported.push(eventId),
			});
			await add([candidate(eventNamed("a-1"), 1, "a")]);
			await add([candidate(eventNamed("b-1"), 1, "b")]);

			await expect(
				outbox.getPending(1, {
					signal: caller.signal,
					deadlineAt: Date.now() + 5_000,
				}),
			).rejects.toThrow("the dispatcher stops");
			expect(reported).toEqual(["a-1"]);
			// A claim that ran on would hold the lock that this poll needs.
			await outbox.getPending(1).catch(() => {});

			expect(decoded.slice(0, 2)).toEqual(["a-1", "a-1"]);
			await teardown();
		});

		it("releases the later events of its source when markDispatched skips it", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim,
				codec: codecWithout("a-1"),
				onUndecodableEvent: () => {},
			});
			await add([candidate(eventNamed("a-1"), 1, "a")]);
			await add([candidate(eventNamed("a-2"), 2, "a")]);
			expect(await outbox.getPending(10)).toEqual([]);

			await outbox.markDispatched(["a-1"]);

			expect(idsOf(await outbox.getPending(10))).toEqual(["a-2"]);
			await teardown();
		});
	});

	describe.each([
		["without claiming", undefined],
		["with claiming", { leaseMs: 60_000 }],
	])("an event whose occurred_at no Date can hold, %s", (_name, claim) => {
		it.each([
			["without a codec", undefined],
			["with a codec", codecWithout()],
		])("holds back only its source, %s", async (_codec, codec) => {
			const reported: PgEventDecodeError[] = [];
			const { add, database, outbox, teardown } = await openOutbox({
				claim,
				codec,
				onUndecodableEvent: (error: PgEventDecodeError) => {
					reported.push(error);
				},
			});
			await add([candidate(eventNamed("a-1"), 1, "a")]);
			await add([candidate(eventNamed("a-2"), 2, "a")]);
			await add([candidate(eventNamed("b-1"), 1, "b")]);
			await database.pool.query(
				"UPDATE ddd_kit_outbox SET occurred_at = 'infinity' WHERE event_id = 'a-1'",
			);

			expect(idsOf(await outbox.getPending(10))).toEqual(["b-1"]);
			expect(reported).toHaveLength(1);
			expect(reported[0]).toBeInstanceOf(PgEventDecodeError);
			expect(reported[0]).toMatchObject({
				eventId: "a-1",
				cause: expect.any(RangeError),
			});
			await teardown();
		});

		it("rejects the poll and claims nothing when no option receives the report", async () => {
			const { add, database, outbox, teardown } = await openOutbox({ claim });
			await add([candidate(eventNamed("b-1"), 1, "b")]);
			await add([candidate(eventNamed("a-1"), 1, "a")]);
			await database.pool.query(
				"UPDATE ddd_kit_outbox SET occurred_at = 'infinity' WHERE event_id = 'a-1'",
			);

			await expect(outbox.getPending(10)).rejects.toMatchObject({
				code: "PG_EVENT_DECODE_FAILED",
				eventId: "a-1",
			});

			const { rows } = await database.pool.query(
				"SELECT event_id FROM ddd_kit_outbox WHERE claimed_until IS NOT NULL",
			);
			expect(rows).toEqual([]);
			await teardown();
		});
	});

	it("rejects deadLetters with PgEventDecodeError for an occurred_at that no Date can hold", async () => {
		const { add, database, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);
		await outbox.moveToDeadLetters({ dispatchId: "event-1" }, {});
		await database.pool.query(
			"UPDATE ddd_kit_outbox SET occurred_at = 'infinity'",
		);

		await expect(outbox.deadLetters()).rejects.toMatchObject({
			code: "PG_EVENT_DECODE_FAILED",
			eventId: "event-1",
			cause: expect.any(RangeError),
		});
		await teardown();
	});

	it("rejects a codec without a report for the events that it cannot decode", async () => {
		const { database, teardown } = await openOutbox();

		expect(
			() =>
				new PgOutbox<ThingHappened>({
					pool: database.pool,
					codec: codecWithout(),
				} as unknown as PgOutboxOptions<ThingHappened>),
		).toThrow(/onUndecodableEvent/);
		await teardown();
	});

	it("counts a failure whose message holds a NUL byte", async () => {
		const { add, database, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);

		await outbox.markFailed(
			{ dispatchId: "event-1" },
			failedWithoutDelay("the broker said \u0000"),
		);

		expect(await outbox.getPending(10)).toMatchObject([
			{ dispatchId: "event-1", attempts: 1 },
		]);
		const { rows } = await database.pool.query(
			"SELECT last_error FROM ddd_kit_outbox",
		);
		expect(rows[0].last_error).toBe("Error: the broker said \uFFFD");
		await teardown();
	});

	it("replaces the redelivery delay of a record with the delay of a later failure report", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);
		await outbox.markFailed(
			{ dispatchId: "event-1" },
			{ error: new Error("the broker is down"), redeliveryDelayMs: 3_600_000 },
		);

		await outbox.markFailed(
			{ dispatchId: "event-1" },
			failedWithoutDelay("the broker is down"),
		);

		expect(await outbox.getPending(10)).toMatchObject([
			{ dispatchId: "event-1", attempts: 2 },
		]);
		await teardown();
	});

	it("rejects a failure report without a redelivery delay", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);
		const withoutDelay = {
			error: new Error("the broker is down"),
		} as FailedOutboxDelivery;

		const report = outbox.markFailed({ dispatchId: "event-1" }, withoutDelay);

		await expect(report).rejects.toThrow(
			new RangeError(
				'PgOutbox: the failure report for record "event-1" has no valid redeliveryDelayMs: got undefined. Pass a finite number of at least 0.',
			),
		);
		await teardown();
	});

	it("rejects a postponement without a redelivery delay", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);
		const withoutDelay = {} as OutboxPostponement;

		const postponement = outbox.postpone(
			{ dispatchId: "event-1" },
			withoutDelay,
		);

		await expect(postponement).rejects.toThrow(
			new RangeError(
				'PgOutbox: the postponement for record "event-1" has no valid redeliveryDelayMs: got undefined. Pass a finite number of at least 0.',
			),
		);
		await teardown();
	});

	it("rejects a postponement without a string dispatchId", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);
		const idInPlaceOfTheRecord = "event-1" as unknown as {
			dispatchId: string;
		};

		const postponement = outbox.postpone(idInPlaceOfTheRecord, {
			redeliveryDelayMs: 0,
		});

		await expect(postponement).rejects.toThrow(
			new TypeError(
				"PgOutbox: the postponement has no string dispatchId. Pass the record that getPending returned.",
			),
		);
		await teardown();
	});

	it("keeps a record pending after more postponements than the attempt ceiling", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);

		for (let i = 0; i < 11; i++) {
			await outbox.postpone(
				{ dispatchId: "event-1" },
				{ redeliveryDelayMs: 0 },
			);
		}

		expect(await outbox.deadLetters()).toEqual([]);
		expect(await outbox.getPending(10)).toMatchObject([
			{ dispatchId: "event-1", attempts: 0, postponements: 11 },
		]);
		await teardown();
	});

	it("postpones a record whose count of postponements is at the largest integer of the column", async () => {
		const { add, database, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);
		await database.pool.query(
			"UPDATE ddd_kit_outbox SET postponements = 2147483647",
		);

		await outbox.postpone({ dispatchId: "event-1" }, { redeliveryDelayMs: 0 });

		expect(await outbox.getPending(10)).toMatchObject([
			{ dispatchId: "event-1", postponements: 2_147_483_647 },
		]);
		await teardown();
	});

	it("moves a record to the dead letters with an error whose message holds a NUL byte", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);

		const deadLetter = await outbox.moveToDeadLetters(
			{ dispatchId: "event-1" },
			{ error: new Error("the broker said \u0000") },
		);

		expect(deadLetter).toMatchObject({
			dispatchId: "event-1",
			attempts: 1,
			lastError: "Error: the broker said \uFFFD",
		});
		await teardown();
	});

	it("keeps the error of a move to the dead letters in place of the error of an earlier failure report", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);
		await outbox.markFailed(
			{ dispatchId: "event-1" },
			failedWithoutDelay("the broker timed out"),
		);

		const deadLetter = await outbox.moveToDeadLetters(
			{ dispatchId: "event-1" },
			{ error: new Error("the broker rejected the payload") },
		);

		expect(deadLetter).toMatchObject({
			attempts: 2,
			lastError: "Error: the broker rejected the payload",
		});
		await teardown();
	});

	it("moves a record to the dead letters when a caller without types passes no failure", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);
		const noFailure = undefined as unknown as { error?: unknown };

		const deadLetter = await outbox.moveToDeadLetters(
			{ dispatchId: "event-1" },
			noFailure,
		);

		expect(deadLetter).toMatchObject({
			dispatchId: "event-1",
			attempts: 1,
		});
		expect(deadLetter).not.toHaveProperty("lastError");
		await teardown();
	});

	it("rejects a move to the dead letters without a string dispatchId", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);
		const idInPlaceOfTheRecord = "event-1" as unknown as {
			dispatchId: string;
		};

		const move = outbox.moveToDeadLetters(idInPlaceOfTheRecord, {
			error: new Error("the broker rejected the payload"),
		});

		await expect(move).rejects.toThrow(
			new TypeError(
				"PgOutbox: the move to the dead letters has no string dispatchId. Pass the record that getPending returned.",
			),
		);
		expect(await outbox.deadLetters()).toEqual([]);
		await teardown();
	});

	it("rejects a failure report without a string dispatchId", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);
		const idInPlaceOfTheRecord = "event-1" as unknown as {
			dispatchId: string;
		};

		const report = outbox.markFailed(
			idInPlaceOfTheRecord,
			failedWithoutDelay("the broker is down"),
		);

		await expect(report).rejects.toThrow(
			new TypeError(
				"PgOutbox: the failure report has no string dispatchId. Pass the record that getPending returned.",
			),
		);
		await teardown();
	});

	it("rejects a limit that is not an integer", async () => {
		const { outbox, teardown } = await openOutbox();

		await expect(outbox.getPending(2.5)).rejects.toThrow(RangeError);
		await teardown();
	});

	it("reads only the start of a large backlog of one source for a poll", {
		timeout: 60_000,
	}, async () => {
		const { database, teardown } = await openOutbox();
		await database.pool.query(
			`INSERT INTO ddd_kit_outbox
				(event_id, aggregate_type, aggregate_id, aggregate_version,
				 commit_sequence, commit_size, event_type, schema_version,
				 occurred_at, payload)
			SELECT 'event-' || n, 'Thing', 'a-1', n, 0, 1, 'ThingHappened', 1,
				now(), '{}'::jsonb
			FROM generate_series(1, 200000) AS n`,
		);
		await database.pool.query("VACUUM ANALYZE ddd_kit_outbox");
		const statements: string[] = [];
		const outbox = new PgOutbox<ThingHappened>({
			pool: {
				connect: database.pool.connect.bind(database.pool),
				query: ((text: string, values?: unknown[]) => {
					statements.push(text);
					return database.pool.query(text, values);
				}) as Pool["query"],
			},
		});

		const records = await outbox.getPending(32);
		const { rows } = await database.pool.query(
			`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statements[0]}`,
			[32],
		);

		const { Plan: plan } = rows[0]["QUERY PLAN"][0];
		expect(records).toHaveLength(32);
		expect(plan["Shared Hit Blocks"] + plan["Shared Read Blocks"]).toBeLessThan(
			100,
		);
		await teardown();
	});

	it("rejects an event id that another source already holds", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);

		await expect(
			add([candidate(eventNamed("event-1"), 1, "a-2")]),
		).rejects.toMatchObject({ code: "EVENT_COLLECTION_FAILED" });

		expect(await outbox.getPending()).toHaveLength(1);
		await teardown();
	});

	it("rejects an event below the head of its source", async () => {
		const { add, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"), 5)]);

		await expect(
			add([candidate(eventNamed("event-2"), 4)]),
		).rejects.toMatchObject({ code: "EVENT_COLLECTION_FAILED" });

		await teardown();
	});

	it("rejects another commit size at one aggregate version", async () => {
		const { add, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"), 1)]);

		await expect(
			add([
				{
					...candidate(eventNamed("event-2"), 1),
					position: { aggregateVersion: 1, commitSequence: 1, commitSize: 2 },
				},
			]),
		).rejects.toMatchObject({ code: "EVENT_COLLECTION_FAILED" });

		await teardown();
	});

	describe("after the purge of a delivered record", () => {
		const addDeliverAndPurge = async (opened: {
			add: (
				candidates: ReadonlyArray<EventCommitCandidate<ThingHappened>>,
			) => Promise<void>;
			outbox: PgOutbox<ThingHappened>;
			database: { pool: Pool };
		}) => {
			await opened.add([candidate(eventNamed("event-5"), 5)]);
			await opened.outbox.markDispatched(["event-5"]);
			await opened.database.pool.query("DELETE FROM ddd_kit_outbox");
		};

		it("treats an exact retry at the head as a retry, so nothing is delivered again", async () => {
			const opened = await openOutbox();
			await addDeliverAndPurge(opened);

			await opened.add([candidate(eventNamed("event-5"), 5)]);

			expect(await opened.outbox.getPending()).toEqual([]);
			await opened.teardown();
		});

		it("rejects another event at the head version, because the head proves another commit", async () => {
			const opened = await openOutbox();
			await addDeliverAndPurge(opened);

			await expect(
				opened.add([candidate(eventNamed("event-other"), 5)]),
			).rejects.toMatchObject({ code: "EVENT_COLLECTION_FAILED" });

			expect(await opened.outbox.getPending()).toEqual([]);
			await opened.teardown();
		});

		it("links the next commit to the head", async () => {
			const opened = await openOutbox();
			await addDeliverAndPurge(opened);

			await opened.add([candidate(eventNamed("event-6"), 6)]);

			const [record] = await opened.outbox.getPending();
			expect(record?.position.previousEventfulAggregateVersion).toBe(5);
			await opened.teardown();
		});
	});

	it.each([
		["a lease of zero", { claim: { leaseMs: 0 } }, "leaseMs"],
		["a negative lease", { claim: { leaseMs: -1 } }, "leaseMs"],
		["a lease that is not an integer", { claim: { leaseMs: 1.5 } }, "leaseMs"],
		["no delivery attempts", { maxDeliveryAttempts: 0 }, "maxDeliveryAttempts"],
		[
			"NaN attempts",
			{ maxDeliveryAttempts: Number.NaN },
			"maxDeliveryAttempts",
		],
	])("rejects %s at construction", (_name, options, field) => {
		expect(
			() =>
				new PgOutbox<ThingHappened>({
					pool: {} as Pool,
					...options,
				}),
		).toThrow(new RegExp(`${field} must be a positive integer`));
	});

	it("moves a record to the dead letters at the tenth failure report by default", async () => {
		const { add, database, teardown } = await openOutbox();
		const outbox = new PgOutbox<ThingHappened>({ pool: database.pool });
		await add([candidate(eventNamed("event-1"), 1)]);
		const deadLetterOfReport: Array<string | undefined> = [];

		for (let report = 1; report <= 10; report++) {
			const deadLetter = await outbox.markFailed(
				{ dispatchId: "event-1" },
				failedWithoutDelay("the broker is down"),
			);
			deadLetterOfReport.push(deadLetter?.dispatchId);
		}

		expect(deadLetterOfReport).toEqual([
			...Array.from({ length: 9 }, () => undefined),
			"event-1",
		]);
		await teardown();
	});

	describe("the records of a removed aggregate", () => {
		const removed = { aggregateType: "Thing", aggregateId: "a-1" };
		const recordsOf = async (database: IsolatedSchema, aggregateId: string) => {
			const { rows } = await database.pool.query(
				"SELECT event_id FROM ddd_kit_outbox WHERE aggregate_id = $1 ORDER BY position",
				[aggregateId],
			);
			return rows.map((row) => row.event_id);
		};

		it("deletes the delivered records of a source when the source ends", async () => {
			const { add, database, outbox, scope, teardown } = await openOutbox();
			await add([candidate(eventNamed("event-1"), 1)]);
			await add([candidate(eventNamed("other-1"), 1, "a-2")]);
			await outbox.markDispatched(["event-1", "other-1"]);

			await scope.transactional((tx) => outbox.endEventSources([removed], tx));

			expect(await recordsOf(database, "a-1")).toEqual([]);
			expect(await recordsOf(database, "a-2")).toEqual(["other-1"]);
			await teardown();
		});

		it("delivers a pending record of an ended source and then deletes it", async () => {
			const { add, database, outbox, scope, teardown } = await openOutbox();
			await add([candidate(eventNamed("event-1"), 1)]);
			await scope.transactional((tx) => outbox.endEventSources([removed], tx));

			const pending = await outbox.getPending(10);
			await outbox.markDispatched(pending.map((record) => record.dispatchId));

			expect(pending.map((record) => record.dispatchId)).toEqual(["event-1"]);
			expect(await recordsOf(database, "a-1")).toEqual([]);
			await teardown();
		});

		it("deletes a dead letter of an ended source when an operator marks it delivered", async () => {
			const { add, database, outbox, scope, teardown } = await openOutbox();
			await add([candidate(eventNamed("event-1"), 1)]);
			for (let attempt = 0; attempt < ATTEMPT_CEILING; attempt++) {
				await outbox.markFailed(
					{ dispatchId: "event-1" },
					failedWithoutDelay("poison"),
				);
			}
			await scope.transactional((tx) => outbox.endEventSources([removed], tx));

			await outbox.markDispatched(["event-1"]);

			expect(await recordsOf(database, "a-1")).toEqual([]);
			await teardown();
		});

		it("makes an acknowledgement wait for an open removal, so no delivered record of the source stays", async () => {
			const { add, database, outbox, teardown } = await openOutbox();
			await add([candidate(eventNamed("event-1"), 1)]);
			const remover = await database.pool.connect();
			await remover.query("BEGIN");
			await outbox.endEventSources([removed], fromPg(remover));
			let settled = false;
			const acknowledgement = outbox
				.markDispatched(["event-1"], {
					signal: new AbortController().signal,
					deadlineAt: Date.now() + 5_000,
				})
				.finally(() => {
					settled = true;
				});
			for (;;) {
				const { rows } = await database.pool.query(
					"SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
				);
				if (settled || rows[0].waiting > 0) break;
			}

			await remover.query("COMMIT");
			remover.release();
			await acknowledgement;

			expect(await recordsOf(database, "a-1")).toEqual([]);
			await teardown();
		});
	});

	it("serializes two transactions of one source, so both link to their predecessor", async () => {
		const { add, outbox, teardown } = await openOutbox();

		const results = await Promise.allSettled(
			Array.from({ length: 10 }, (_, index) =>
				add([candidate(eventNamed(`event-${index + 1}`), index + 1)]),
			),
		);

		const pending = await outbox.getPending();
		const versions = pending.map(({ position }) => position.aggregateVersion);
		const committed = results.filter((result) => result.status === "fulfilled");
		expect(committed.length).toBeGreaterThan(0);
		expect(pending).toHaveLength(committed.length);
		// A commit below the head rejects, so the commit order is ascending.
		expect(versions).toEqual([...versions].sort((a, b) => a - b));
		pending.forEach(({ position }, index) => {
			expect(position.previousEventfulAggregateVersion).toBe(
				index === 0 ? null : (versions[index - 1] ?? null),
			);
		});
		await teardown();
	});

	it("delivers through OutboxDispatcher and stops returning delivered records", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);
		const delivered: string[] = [];
		const silent: OutboxDispatcherObservers<ThingHappened> = {
			onPollError: () => {},
			onDispatchError: () => {},
			onDeadLetter: () => {},
		};
		const dispatcher = new OutboxDispatcher<ThingHappened>({
			outbox,
			sink: {
				publish: async (record) => {
					delivered.push(record.event.eventId);
				},
			},
			observers: silent,
		});

		await dispatcher.drainOnce();

		expect(delivered).toEqual(["event-1"]);
		expect(await outbox.getPending()).toEqual([]);
		await teardown();
	});

	it("moves a record to the dead letters through OutboxDispatcher at its first permanent failure, and delivers the later record of the source", async () => {
		const { add, outbox, teardown } = await openOutbox();
		await add([candidate(eventNamed("event-1"))]);
		await add([candidate(eventNamed("event-2"), 2)]);
		const delivered: string[] = [];
		const deadLettered: string[] = [];
		const dispatcher = new OutboxDispatcher<ThingHappened>({
			outbox,
			sink: {
				publish: async (record) => {
					if (record.event.eventId === "event-1") {
						throw new Error("the broker rejected the payload");
					}
					delivered.push(record.event.eventId);
				},
			},
			classifyFailure: () => "permanent",
			observers: {
				onPollError: () => {},
				onDispatchError: () => {},
				onDeadLetter: (record) => {
					deadLettered.push(record.dispatchId);
				},
			},
		});

		await dispatcher.drainOnce();

		expect(deadLettered).toEqual(["event-1"]);
		expect(delivered).toEqual(["event-2"]);
		expect(await outbox.deadLetters()).toMatchObject([
			{
				dispatchId: "event-1",
				attempts: 1,
				lastError: "Error: the broker rejected the payload",
			},
		]);
		expect(await outbox.getPending()).toEqual([]);
		await teardown();
	});

	it("stops waiting for a hanging poll when the signal aborts", async () => {
		const outbox = new PgOutbox<ThingHappened>({
			pool: {
				query: () => new Promise(() => {}),
				connect: () => new Promise(() => {}),
			} as unknown as Pool,
		});
		const controller = new AbortController();
		const reason = new Error("the deadline passed");

		const poll = outbox.getPending(1, {
			signal: controller.signal,
			deadlineAt: Date.now() + 1_000,
		});
		controller.abort(reason);

		await expect(poll).rejects.toBe(reason);
	});

	describe("competing dispatchers", () => {
		it("hands a record to one dispatcher only", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"))]);

			const first = await outbox.getPending(10);
			const second = await outbox.getPending(10);

			expect(first.map((r) => r.dispatchId)).toEqual(["event-1"]);
			expect(second).toEqual([]);
			await teardown();
		});

		it("holds back a later event of a source while an earlier one is claimed", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"), 1)]);
			await add([candidate(eventNamed("event-2"), 2)]);
			await add([candidate(eventNamed("event-3"), 1, "a-2")]);

			const first = await outbox.getPending(1);
			const second = await outbox.getPending(10);

			expect(first.map((r) => r.dispatchId)).toEqual(["event-1"]);
			expect(second.map((r) => r.dispatchId)).toEqual(["event-3"]);
			await outbox.markDispatched(["event-1"]);
			const third = await outbox.getPending(10);
			expect(third.map((r) => r.dispatchId)).toEqual(["event-2"]);
			await teardown();
		});

		it("keeps the order of a source across many concurrent polls", {
			repeats: 20,
			timeout: 30_000,
		}, async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 60_000 },
			});
			for (let version = 1; version <= 20; version += 1) {
				await add([candidate(eventNamed(`event-${version}`), version)]);
			}
			const delivered: number[] = [];
			const stopAt = Date.now() + 4_000;
			const poller = async () => {
				while (delivered.length < 20 && Date.now() < stopAt) {
					const records = await outbox.getPending(1);
					for (const record of records) {
						delivered.push(record.position.aggregateVersion);
						await outbox.markDispatched([record.dispatchId]);
					}
				}
			};

			await Promise.all([poller(), poller(), poller(), poller()]);

			expect(delivered).toEqual(
				Array.from({ length: 20 }, (_, index) => index + 1),
			);
			await teardown();
		});

		it("delivers each record one time when a batch outlasts the lease of its claims", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 2_000 },
			});
			const eventIds = Array.from({ length: 10 }, (_, i) => `event-${i + 1}`);
			await add(
				eventIds.map((eventId) => candidate(eventNamed(eventId), 1, eventId)),
			);
			const delivered: string[] = [];
			const dispatcher = () =>
				new OutboxDispatcher<ThingHappened>({
					outbox,
					sink: {
						publish: async (record) => {
							delivered.push(record.dispatchId);
							await new Promise((resolve) => setTimeout(resolve, 250));
						},
					},
					deliveryTimeoutMs: 500,
					storageTimeoutMs: 500,
					observers: {
						onDispatchError: () => {},
						onPollError: () => {},
						onDeadLetter: () => {},
					},
				});
			const first = dispatcher().drainOnce();
			await new Promise((resolve) => setTimeout(resolve, 2_100));

			await Promise.all([first, dispatcher().drainOnce()]);

			expect([...delivered].sort()).toEqual([...eventIds].sort());
			await teardown();
		});

		it("gives a record to another dispatcher after the lease of a crashed one ends", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 1 },
			});
			await add([candidate(eventNamed("event-1"))]);
			await outbox.getPending(10);
			await new Promise((resolve) => setTimeout(resolve, 20));

			const reclaimed = await outbox.getPending(10);

			expect(reclaimed.map((r) => r.dispatchId)).toEqual(["event-1"]);
			await teardown();
		});

		it("starts the lease after the wait for the claim lock", async () => {
			const { add, database, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"))]);
			const holder = await database.pool.connect();
			await holder.query("BEGIN");
			const { rows: keys } = await holder.query(
				"SELECT hashtextextended('ddd_kit_outbox'::regclass::oid::text, 0) AS key",
			);
			await holder.query("SELECT pg_advisory_xact_lock($1::bigint)", [
				keys[0].key,
			]);
			// The database sets the lease, and its clock can differ from the clock here.
			const { rows: clock } = await holder.query(
				"SELECT extract(epoch FROM clock_timestamp()) * 1000 AS now",
			);
			const start = Number(clock[0].now);
			const claiming = outbox.getPending(10);
			await new Promise((resolve) => setTimeout(resolve, 200));
			await holder.query("COMMIT");
			holder.release();
			await claiming;

			const { rows } = await database.pool.query(
				"SELECT extract(epoch FROM claimed_until) * 1000 AS until FROM ddd_kit_outbox",
			);
			expect(Number(rows[0].until)).toBeGreaterThanOrEqual(
				start + 200 + 60_000 - 50,
			);
			await teardown();
		});

		it("rolls back a claim that the caller aborted, so no record is stranded", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"))]);
			const controller = new AbortController();

			const poll = outbox.getPending(10, {
				signal: controller.signal,
				deadlineAt: Date.now() + 5_000,
			});
			controller.abort(new Error("the deadline passed"));
			await expect(poll).rejects.toThrow("the deadline passed");

			await expect
				.poll(async () =>
					(await outbox.getPending(10)).map((r) => r.dispatchId),
				)
				.toEqual(["event-1"]);
			await teardown();
		});

		it("cancels a statement in the database when the deadline passes", async () => {
			const { add, database, outbox, teardown } = await openOutbox();
			await add([candidate(eventNamed("event-1"))]);
			const blocker = await database.pool.connect();
			await blocker.query("BEGIN");
			await blocker.query("LOCK TABLE ddd_kit_outbox IN ACCESS EXCLUSIVE MODE");

			await expect(
				outbox.getPending(10, {
					signal: new AbortController().signal,
					deadlineAt: Date.now() + 100,
				}),
			).rejects.toMatchObject({ code: "57014" });

			await blocker.query("ROLLBACK");
			blocker.release();
			await teardown();
		});

		it.each(["repeatable read", "serializable"])(
			"claims with a context on a database whose default isolation is %s",
			async (defaultTransactionIsolation) => {
				const { add, outbox, teardown } = await openOutbox({
					claim: { leaseMs: 60_000 },
					defaultTransactionIsolation,
				});
				await add([candidate(eventNamed("event-1"))]);

				const claimed = await outbox.getPending(10, {
					signal: new AbortController().signal,
					deadlineAt: Date.now() + 5_000,
				});

				expect(claimed.map((r) => r.dispatchId)).toEqual(["event-1"]);
				await teardown();
			},
		);

		it("holds back a failed record for its redelivery delay and not for its lease", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"))]);
			const claimed = await claimOne(outbox);

			await outbox.markFailed(claimed, {
				error: new Error("the broker is down"),
				redeliveryDelayMs: 500,
			});

			expect(await outbox.getPending(10)).toEqual([]);
			await expect
				.poll(() => outbox.getPending(10), { timeout: 3_000 })
				.toMatchObject([{ dispatchId: "event-1", attempts: 1 }]);
			await teardown();
		});

		it("returns a failed record without a redelivery delay before its lease ends", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"))]);
			const claimed = await claimOne(outbox);

			await outbox.markFailed(
				claimed,
				failedWithoutDelay("the broker is down"),
			);

			expect(await outbox.getPending(10)).toMatchObject([
				{ dispatchId: "event-1", attempts: 1 },
			]);
			await teardown();
		});

		it("holds back a later event while another statement locks the earlier one after its lease", async () => {
			const { add, database, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 1 },
			});
			await add([candidate(eventNamed("event-1"), 1)]);
			await add([candidate(eventNamed("event-2"), 2)]);
			await outbox.getPending(1);
			await new Promise((resolve) => setTimeout(resolve, 20));
			const lateAcknowledgement = await database.pool.connect();
			await lateAcknowledgement.query("BEGIN");
			await lateAcknowledgement.query(
				"SELECT 1 FROM ddd_kit_outbox WHERE event_id = 'event-1' FOR UPDATE",
			);

			const claimed = await outbox.getPending(10);

			expect(claimed).toEqual([]);
			await lateAcknowledgement.query("ROLLBACK");
			lateAcknowledgement.release();
			await teardown();
		});

		it.each([
			["without a context", () => undefined],
			[
				"with a context",
				() => ({
					signal: new AbortController().signal,
					deadlineAt: Date.now() + 5_000,
				}),
			],
		])(
			"leaves the held events of a poll %s unclaimed, so another dispatcher gets them at once",
			async (_name, context) => {
				const { add, database, outbox, teardown } = await openOutbox({
					claim: { leaseMs: 60_000 },
				});
				const dispatcherWithOldCodec = new PgOutbox<ThingHappened>({
					pool: database.pool,
					maxDeliveryAttempts: ATTEMPT_CEILING,
					claim: { leaseMs: 60_000 },
					codec: codecWithout("b-1"),
					onUndecodableEvent: () => {},
				});
				await add([candidate(eventNamed("a-1"), 1, "a")]);
				await add([candidate(eventNamed("b-1"), 1, "b")]);
				await add([candidate(eventNamed("b-2"), 2, "b")]);

				const ofOldCodec = await dispatcherWithOldCodec.getPending(
					10,
					context(),
				);
				const ofNewCodec = await outbox.getPending(10);

				expect(idsOf(ofOldCodec)).toEqual(["a-1"]);
				expect(
					ofNewCodec.map(({ dispatchId, claimToken }) => [
						dispatchId,
						claimToken,
					]),
				).toEqual([
					["b-1", "1"],
					["b-2", "1"],
				]);
				await teardown();
			},
		);

		it("gives each further read of a poll only the time that is left until the deadline", async () => {
			const { add, database, teardown } = await openOutbox();
			const timeoutsMs: number[] = [];
			const outbox = new PgOutbox<ThingHappened>({
				pool: poolThatObservesReads(database.pool, async (client) => {
					const { rows } = await client.query(
						"SELECT setting::int AS ms FROM pg_settings WHERE name = 'statement_timeout'",
					);
					timeoutsMs.push(rows[0].ms);
				}),
				claim: { leaseMs: 60_000 },
				codec: {
					encode: (event) => event,
					decode: () => {
						const end = Date.now() + 100;
						while (Date.now() < end);
						throw new Error("unknown schema version");
					},
				},
				onUndecodableEvent: () => {},
			});
			await add([candidate(eventNamed("a-1"), 1, "a")]);

			await outbox.getPending(1, {
				signal: new AbortController().signal,
				deadlineAt: Date.now() + 10_000,
			});

			expect(timeoutsMs).toHaveLength(2);
			const [first = 0, second = 0] = timeoutsMs;
			expect(second).toBeGreaterThan(0);
			expect(second).toBeLessThanOrEqual(first - 100);
			await teardown();
		});

		it("keeps the claim of another dispatcher when a failure report comes after the lease", async () => {
			const { add, database, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 1 },
			});
			const otherDispatcher = new PgOutbox<ThingHappened>({
				pool: database.pool,
				maxDeliveryAttempts: ATTEMPT_CEILING,
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"))]);
			const replaced = await claimOne(outbox);
			await new Promise((resolve) => setTimeout(resolve, 20));
			await otherDispatcher.getPending(10);

			await outbox.markFailed(replaced, failedWithoutDelay("the late failure"));

			expect(await otherDispatcher.getPending(10)).toEqual([]);
			await teardown();
		});

		it("ignores a failure report at the attempt ceiling for a claim that another dispatcher replaced", async () => {
			const { add, database, teardown } = await openOutbox();
			const lateDispatcher = new PgOutbox<ThingHappened>({
				pool: database.pool,
				maxDeliveryAttempts: 1,
				claim: { leaseMs: 1 },
			});
			const holdingDispatcher = new PgOutbox<ThingHappened>({
				pool: database.pool,
				maxDeliveryAttempts: 1,
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"), 1)]);
			await add([candidate(eventNamed("event-2"), 2)]);
			const replaced = await claimOne(lateDispatcher);
			await new Promise((resolve) => setTimeout(resolve, 20));
			const held = await holdingDispatcher.getPending(1);

			const deadLetter = await lateDispatcher.markFailed(
				replaced,
				failedWithoutDelay("the late failure"),
			);

			expect(held.map((r) => r.dispatchId)).toEqual(["event-1"]);
			expect(deadLetter).toBeUndefined();
			expect(await holdingDispatcher.deadLetters()).toEqual([]);
			expect(await holdingDispatcher.getPending(10)).toEqual([]);
			await teardown();
		});

		it("counts the failure report of a claim whose lease ended when no later claim replaced it", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 1 },
			});
			await add([candidate(eventNamed("event-1"))]);
			const claimed = await claimOne(outbox);
			await new Promise((resolve) => setTimeout(resolve, 20));

			await outbox.markFailed(
				claimed,
				failedWithoutDelay("the broker is down"),
			);

			expect(await outbox.getPending(10)).toMatchObject([
				{ dispatchId: "event-1", attempts: 1 },
			]);
			await teardown();
		});

		it("rejects a postponement without a claim token", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"))]);
			await outbox.getPending(10);

			const postponement = outbox.postpone(
				{ dispatchId: "event-1" },
				{ redeliveryDelayMs: 0 },
			);

			await expect(postponement).rejects.toThrow(
				new TypeError(
					'PgOutbox: the postponement for record "event-1" has no claimToken. With the option `claim`, pass the record that getPending returned.',
				),
			);
			await teardown();
		});

		it("ends the claim and the redelivery delay of a record that moves to the dead letters", async () => {
			const { add, database, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"))]);
			await add([candidate(eventNamed("event-2"), 1, "a-2")]);
			const [claimed, postponed] = await outbox.getPending(10);
			if (!claimed || !postponed) throw new Error("The poll claimed no record");
			await outbox.postpone(postponed, { redeliveryDelayMs: 60_000 });

			await outbox.moveToDeadLetters(claimed, { error: new Error("poison") });
			await outbox.moveToDeadLetters(postponed, { error: new Error("poison") });

			const { rows } = await database.pool.query(
				`SELECT event_id, status, claimed_until, deliverable_at
				FROM ddd_kit_outbox
				ORDER BY position`,
			);
			expect(rows).toEqual([
				{
					event_id: "event-1",
					status: "dead",
					claimed_until: null,
					deliverable_at: null,
				},
				{
					event_id: "event-2",
					status: "dead",
					claimed_until: null,
					deliverable_at: null,
				},
			]);
			await teardown();
		});

		it("rejects a release without a claim token and ends no claim", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"))]);
			await add([candidate(eventNamed("event-2"), 1, "a-2")]);
			const [claimed] = await outbox.getPending(10);
			if (!claimed) throw new Error("The poll claimed no record");

			const release = outbox.releaseClaims([
				claimed,
				{ dispatchId: "event-2" },
			]);

			await expect(release).rejects.toThrow(
				new TypeError(
					'PgOutbox: the release of a claim for record "event-2" has no claimToken. With the option `claim`, pass the record that getPending returned.',
				),
			);
			expect(await outbox.getPending(10)).toEqual([]);
			await teardown();
		});

		it("gives the records that a stopped dispatcher did not deliver to another dispatcher at once", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 120_000 },
			});
			await add([candidate(eventNamed("event-1"))]);
			await add([candidate(eventNamed("event-2"), 2)]);
			await add([candidate(eventNamed("event-3"), 1, "a-2")]);
			await add([candidate(eventNamed("event-4"), 2, "a-2")]);
			const shutdown = new AbortController();
			const observers: OutboxDispatcherObservers<ThingHappened> = {
				onDispatchError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			};
			const stopped = new OutboxDispatcher<ThingHappened>({
				outbox,
				sink: {
					publish: () => {
						shutdown.abort();
						return new Promise<void>(() => {});
					},
				},
				observers,
			});
			const delivered: string[] = [];
			const other = new OutboxDispatcher<ThingHappened>({
				outbox,
				sink: {
					publish: async (record) => {
						delivered.push(record.dispatchId);
					},
				},
				observers,
			});

			await stopped.drainOnce(shutdown.signal);
			await other.drainOnce();

			// The sink of the stopped dispatcher can have event-1, so its claim
			// holds back its source.
			expect(delivered).toEqual(["event-3", "event-4"]);
			await teardown();
		});

		it("rejects a move to the dead letters without a claim token", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"))]);
			await outbox.getPending(10);

			const move = outbox.moveToDeadLetters(
				{ dispatchId: "event-1" },
				{ error: new Error("the broker rejected the payload") },
			);

			await expect(move).rejects.toThrow(
				new TypeError(
					'PgOutbox: the move to the dead letters for record "event-1" has no claimToken. With the option `claim`, pass the record that getPending returned.',
				),
			);
			expect(await outbox.deadLetters()).toEqual([]);
			await teardown();
		});

		it("rejects a failure report without a claim token", async () => {
			const { add, outbox, teardown } = await openOutbox({
				claim: { leaseMs: 60_000 },
			});
			await add([candidate(eventNamed("event-1"))]);
			await outbox.getPending(10);

			const report = outbox.markFailed(
				{ dispatchId: "event-1" },
				failedWithoutDelay("the broker is down"),
			);

			await expect(report).rejects.toThrow(
				new TypeError(
					'PgOutbox: the failure report for record "event-1" has no claimToken. With the option `claim`, pass the record that getPending returned.',
				),
			);
			await teardown();
		});
	});
});

describe("PgOutbox.addForDeliveryByCaller", () => {
	const rejection = { code: "EVENT_COLLECTION_FAILED" };

	async function openOutboxOfACaller(
		options: Parameters<typeof openOutbox>[0] = {},
	) {
		const opened = await openOutbox(options);
		return {
			...opened,
			addForDeliveryByCaller: (
				candidates: ReadonlyArray<EventCommitCandidate<ThingHappened>>,
			) =>
				opened.scope.transactional((tx) =>
					opened.outbox.addForDeliveryByCaller(candidates, tx),
				),
			storedRecords: async () =>
				(
					await opened.database.pool.query(
						"SELECT event_id, status FROM ddd_kit_outbox ORDER BY position",
					)
				).rows,
		};
	}

	it("returns each new record with the predecessor link of its commit", async () => {
		const { addForDeliveryByCaller, teardown } = await openOutboxOfACaller();
		const first = candidate(eventNamed("event-1"), 1);
		const commitOfTwo = [0, 1].map((commitSequence) => ({
			...candidate(eventNamed(`event-3-${commitSequence}`), 3),
			position: { aggregateVersion: 3, commitSequence, commitSize: 2 },
		}));

		const firstRecords = await addForDeliveryByCaller([first]);
		const nextRecords = await addForDeliveryByCaller(commitOfTwo);

		expect(firstRecords).toEqual([
			{
				...first,
				position: { ...first.position, previousEventfulAggregateVersion: null },
			},
		]);
		expect(nextRecords).toEqual(
			commitOfTwo.map((member) => ({
				...member,
				position: { ...member.position, previousEventfulAggregateVersion: 1 },
			})),
		);
		await teardown();
	});

	it("serializes two transactions of one source, so each record links to its predecessor", async () => {
		const { addForDeliveryByCaller, teardown } = await openOutboxOfACaller();

		const results = await Promise.allSettled(
			Array.from({ length: 10 }, (_, index) =>
				addForDeliveryByCaller([
					candidate(eventNamed(`event-${index + 1}`), index + 1),
				]),
			),
		);

		const positions = results
			.flatMap((result) => (result.status === "fulfilled" ? result.value : []))
			.map((record) => record.position)
			.sort((a, b) => a.aggregateVersion - b.aggregateVersion);
		expect(positions.length).toBeGreaterThan(0);
		positions.forEach((position, index) => {
			expect(position.previousEventfulAggregateVersion).toBe(
				positions[index - 1]?.aggregateVersion ?? null,
			);
		});
		await teardown();
	});

	it("returns no record for an exact retry, and stores no second record", async () => {
		const { addForDeliveryByCaller, storedRecords, teardown } =
			await openOutboxOfACaller();
		await addForDeliveryByCaller([candidate(eventNamed("event-1"))]);

		const retried = await addForDeliveryByCaller([
			candidate(eventNamed("event-1")),
		]);

		expect(retried).toEqual([]);
		expect(await storedRecords()).toHaveLength(1);
		await teardown();
	});

	it("returns only the new records of a commit that holds a retry and a new event", async () => {
		const { addForDeliveryByCaller, teardown } = await openOutboxOfACaller();
		await addForDeliveryByCaller([candidate(eventNamed("event-1"), 1)]);

		const records = await addForDeliveryByCaller([
			candidate(eventNamed("event-1"), 1),
			candidate(eventNamed("event-2"), 2),
		]);

		expect(records.map((record) => record.event.eventId)).toEqual(["event-2"]);
		await teardown();
	});

	it("returns no record for a retry at the head after the purge of its record", async () => {
		const { addForDeliveryByCaller, database, storedRecords, teardown } =
			await openOutboxOfACaller();
		await addForDeliveryByCaller([candidate(eventNamed("event-5"), 5)]);
		await database.pool.query("DELETE FROM ddd_kit_outbox");

		const retried = await addForDeliveryByCaller([
			candidate(eventNamed("event-5"), 5),
		]);

		expect(retried).toEqual([]);
		expect(await storedRecords()).toEqual([]);
		await teardown();
	});

	it("rejects an event id that another source already holds", async () => {
		const { addForDeliveryByCaller, teardown } = await openOutboxOfACaller();
		await addForDeliveryByCaller([candidate(eventNamed("event-1"))]);

		await expect(
			addForDeliveryByCaller([candidate(eventNamed("event-1"), 1, "a-2")]),
		).rejects.toMatchObject(rejection);

		await teardown();
	});

	it("rejects an event of a source that ended", async () => {
		const { addForDeliveryByCaller, outbox, scope, teardown } =
			await openOutboxOfACaller();
		await addForDeliveryByCaller([candidate(eventNamed("event-1"), 1)]);
		await scope.transactional((tx) =>
			outbox.endEventSources(
				[{ aggregateType: "Thing", aggregateId: "a-1" }],
				tx,
			),
		);

		await expect(
			addForDeliveryByCaller([candidate(eventNamed("event-2"), 2)]),
		).rejects.toMatchObject(rejection);

		await teardown();
	});

	it("rejects an event below the head of its source", async () => {
		const { addForDeliveryByCaller, teardown } = await openOutboxOfACaller();
		await addForDeliveryByCaller([candidate(eventNamed("event-1"), 5)]);

		await expect(
			addForDeliveryByCaller([candidate(eventNamed("event-2"), 4)]),
		).rejects.toMatchObject(rejection);

		await teardown();
	});

	it("rejects another commit size at one aggregate version", async () => {
		const { addForDeliveryByCaller, teardown } = await openOutboxOfACaller();
		await addForDeliveryByCaller([candidate(eventNamed("event-1"), 1)]);

		await expect(
			addForDeliveryByCaller([
				{
					...candidate(eventNamed("event-2"), 1),
					position: { aggregateVersion: 1, commitSequence: 1, commitSize: 2 },
				},
			]),
		).rejects.toMatchObject(rejection);

		await teardown();
	});

	it("rejects a second event at one source position", async () => {
		const { addForDeliveryByCaller, teardown } = await openOutboxOfACaller();
		await addForDeliveryByCaller([candidate(eventNamed("event-1"), 1)]);

		await expect(
			addForDeliveryByCaller([candidate(eventNamed("event-2"), 1)]),
		).rejects.toMatchObject(rejection);

		await teardown();
	});

	describe("behind a writer that delivers the returned records", () => {
		async function openWriterAndDeliveries() {
			const opened = await openOutboxOfACaller();
			await opened.database.pool.query(
				"CREATE TABLE caller_delivery (event_id text NOT NULL)",
			);
			const writer: OutboxWriter<ThingHappened, PgQueryExecutor> = {
				add: async (candidates, tx) => {
					const records = await opened.outbox.addForDeliveryByCaller(
						candidates,
						tx,
					);
					for (const record of records) {
						await tx.query("INSERT INTO caller_delivery VALUES ($1)", [
							record.event.eventId,
						]);
					}
				},
				endEventSources: (sources, tx) =>
					opened.outbox.endEventSources(sources, tx),
			};
			const deliveries = async () =>
				(
					await opened.database.pool.query(
						"SELECT event_id FROM caller_delivery",
					)
				).rows;
			return { ...opened, writer, deliveries };
		}

		it("commits the record together with the delivery of the writer", async () => {
			const { deliveries, scope, storedRecords, teardown, writer } =
				await openWriterAndDeliveries();

			await scope.transactional((tx) =>
				writer.add([candidate(eventNamed("event-1"))], tx),
			);

			expect(await deliveries()).toEqual([{ event_id: "event-1" }]);
			expect(await storedRecords()).toEqual([
				{ event_id: "event-1", status: "dispatched" },
			]);
			await teardown();
		});

		it("keeps no record and no delivery after a rollback, so the next attempt delivers the event", async () => {
			const { deliveries, scope, storedRecords, teardown, writer } =
				await openWriterAndDeliveries();
			await scope
				.transactional(async (tx) => {
					await writer.add([candidate(eventNamed("event-1"))], tx);
					throw ROLLBACK;
				})
				.catch((error: unknown) => {
					if (error !== ROLLBACK) throw error;
				});
			const afterTheRollback = [await deliveries(), await storedRecords()];

			await scope.transactional((tx) =>
				writer.add([candidate(eventNamed("event-1"))], tx),
			);

			expect(afterTheRollback).toEqual([[], []]);
			expect(await deliveries()).toEqual([{ event_id: "event-1" }]);
			await teardown();
		});

		it("delivers an event one time when its commit runs two times", async () => {
			const { deliveries, scope, teardown, writer } =
				await openWriterAndDeliveries();
			const commit = () =>
				scope.transactional((tx) =>
					writer.add([candidate(eventNamed("event-1"))], tx),
				);
			await commit();

			await commit();

			expect(await deliveries()).toEqual([{ event_id: "event-1" }]);
			await teardown();
		});
	});

	describe.each([
		["without claiming", undefined],
		["with claiming", { leaseMs: 60_000 }],
	])("next to a dispatcher %s", (_name, claim) => {
		it("never gives a record of the call to the dispatcher, also when its source has a pending record", async () => {
			const { add, addForDeliveryByCaller, outbox, teardown } =
				await openOutboxOfACaller({ claim });
			await add([candidate(eventNamed("event-1"), 1)]);
			await addForDeliveryByCaller([candidate(eventNamed("event-2"), 2)]);

			const firstPoll = await outbox.getPending(10);
			await outbox.markDispatched(firstPoll.map((record) => record.dispatchId));
			const nextPoll = await outbox.getPending(10);

			expect(firstPoll.map((record) => record.dispatchId)).toEqual(["event-1"]);
			expect(nextPoll).toEqual([]);
			await teardown();
		});

		it("does not hold back a later pending record of the source", async () => {
			const { add, addForDeliveryByCaller, outbox, teardown } =
				await openOutboxOfACaller({ claim });
			await addForDeliveryByCaller([candidate(eventNamed("event-1"), 1)]);
			await add([candidate(eventNamed("event-2"), 2)]);

			const [record] = await outbox.getPending(10);

			expect(record).toMatchObject({
				dispatchId: "event-2",
				position: { previousEventfulAggregateVersion: 1 },
			});
			await teardown();
		});
	});

	it("keeps a record of the call as it is after a failure report", async () => {
		const { addForDeliveryByCaller, outbox, storedRecords, teardown } =
			await openOutboxOfACaller();
		await addForDeliveryByCaller([candidate(eventNamed("event-1"))]);

		const deadLetter = await outbox.markFailed(
			{ dispatchId: "event-1" },
			failedWithoutDelay("late"),
		);

		expect(deadLetter).toBeUndefined();
		expect(await storedRecords()).toEqual([
			{ event_id: "event-1", status: "dispatched" },
		]);
		await teardown();
	});

	it("deletes the records of the call when their source ends", async () => {
		const { addForDeliveryByCaller, outbox, scope, storedRecords, teardown } =
			await openOutboxOfACaller();
		await addForDeliveryByCaller([candidate(eventNamed("event-1"), 1)]);
		await addForDeliveryByCaller([candidate(eventNamed("other-1"), 1, "a-2")]);

		await scope.transactional((tx) =>
			outbox.endEventSources(
				[{ aggregateType: "Thing", aggregateId: "a-1" }],
				tx,
			),
		);

		expect(await storedRecords()).toEqual([
			{ event_id: "other-1", status: "dispatched" },
		]);
		await teardown();
	});

	it("stores the event that the codec encoded, and returns the event of the caller", async () => {
		const at = new Date("2026-01-05T10:20:30.456Z");
		const { addForDeliveryByCaller, database, teardown } =
			await openOutboxOfACaller({
				codec: {
					encode: (event) => ({
						...event,
						payload: { at: (event.payload as { at: Date }).at.toISOString() },
					}),
					decode: (stored) => ({
						...stored,
						type: "ThingHappened",
						payload: { at: new Date((stored.payload as { at: string }).at) },
					}),
				},
				onUndecodableEvent: () => {},
			});
		const event = eventNamed("event-1", { at });

		const [record] = await addForDeliveryByCaller([candidate(event)]);

		expect(record?.event).toBe(event);
		const { rows } = await database.pool.query(
			"SELECT payload FROM ddd_kit_outbox",
		);
		expect(rows[0].payload).toEqual({ at: at.toISOString() });
		await teardown();
	});
});
