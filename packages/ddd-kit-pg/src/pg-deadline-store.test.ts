import { DeadlineProcessor } from "@shirudo/ddd-kit";
import {
	createDeadlineStoreContractTests,
	type DeadlineStoreContractPayload,
} from "@shirudo/ddd-kit/testing";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vite-plus/test";
import { openIsolatedSchema } from "../test/isolated-schema";
import { PgDeadlineStore } from "./pg-deadline-store";
import { fromPgPool } from "./pg-pool-executor";
import type { PgQueryExecutor } from "./pg-query-executor";
import { PgTransactionScope } from "./pg-transaction-scope";

const ATTEMPT_CEILING = 3;
const ROLLBACK = new Error("the contract suite asked for a rollback");

describe("PgDeadlineStore contract suite", () => {
	const tests = createDeadlineStoreContractTests({
		createEnvironment: async () => {
			const database = await openIsolatedSchema();
			await database.applySql("deadline.sql");
			const scope = new PgTransactionScope(database.pool);
			const poll = fromPgPool(database.pool);
			const options = { maxDeliveryAttempts: ATTEMPT_CEILING };
			const pollStore = new PgDeadlineStore<DeadlineStoreContractPayload>(
				poll,
				options,
			);
			// The suite calls one store inside and outside its transactions, so the
			// write side of this harness follows the transaction that is open.
			let transaction: PgQueryExecutor | undefined;
			const writeStore = () =>
				new PgDeadlineStore<DeadlineStoreContractPayload>(
					transaction ?? poll,
					options,
				);
			const inTransaction = <R>(work: () => Promise<R>) =>
				scope.transactional(async (tx) => {
					transaction = tx;
					try {
						return await work();
					} finally {
						transaction = undefined;
					}
				});
			return {
				store: {
					schedule: (deadline) => writeStore().schedule(deadline),
					cancel: (processName, key) => writeStore().cancel(processName, key),
					due: (now, limit, context) => pollStore.due(now, limit, context),
					markDelivered: (ids, context) =>
						pollStore.markDelivered(ids, context),
					markFailed: (id, error, context) =>
						pollStore.markFailed(id, error, context),
					postpone: (id, until, context) =>
						pollStore.postpone(id, until, context),
					moveToDeadLetters: (id, error, context) =>
						pollStore.moveToDeadLetters(id, error, context),
					deadLetters: () => pollStore.deadLetters(),
				},
				run: inTransaction,
				runRolledBack: async (work) => {
					await inTransaction(async () => {
						await work();
						throw ROLLBACK;
					}).catch((error: unknown) => {
						if (error !== ROLLBACK) throw error;
					});
					return undefined as never;
				},
				teardown: database.teardown,
			};
		},
		failuresToDeadLetter: ATTEMPT_CEILING,
		providesRolledBackRuns: true,
	});

	for (const test of tests) {
		(test.skipped ? it.skip : it)(test.name, test.run);
	}

	it("runs with zero skips", () => {
		expect(tests.filter((test) => test.skipped)).toEqual([]);
	});
});

describe("PgDeadlineStore", () => {
	const openStore = async () => {
		const database = await openIsolatedSchema();
		await database.applySql("deadline.sql");
		return {
			database,
			scope: new PgTransactionScope(database.pool),
			store: new PgDeadlineStore<unknown>(fromPgPool(database.pool)),
		};
	};
	const at = new Date("2026-03-01T10:00:00.000Z");

	it.each([
		["an object", { kind: "timeout" }],
		["null", null],
		["undefined", undefined],
	])("delivers %s as the payload", async (_name, payload) => {
		const { database, store } = await openStore();

		await store.schedule({
			processName: "saga",
			key: "order-1",
			dueAt: at,
			payload,
		});

		const [due] = await store.due(at, 1);
		expect(due).toHaveProperty("payload");
		expect(due?.payload).toStrictEqual(payload);
		await database.teardown();
	});

	it.each([
		["-infinity", -8.64e15],
		["infinity", 8.64e15],
		["294276-12-31 00:00:00+00", 8.64e15],
	])(
		"delivers a deadline with a due_at of %s at the nearest time that a Date can hold, with its neighbors",
		async (stored, time) => {
			const { database, store } = await openStore();
			for (const key of ["forced", "neighbor"]) {
				await store.schedule({
					processName: "saga",
					key,
					dueAt: at,
					payload: null,
				});
			}
			await database.pool.query(
				"UPDATE ddd_kit_deadline SET due_at = $1::timestamptz WHERE key = 'forced'",
				[stored],
			);

			const due = await store.due(at, 10);

			expect(due.map(({ key }) => key)).toEqual(["forced", "neighbor"]);
			expect(due[0]?.dueAt).toStrictEqual(new Date(time));
			await database.teardown();
		},
	);

	it("reports and lists the dead letter of a deadline with a due_at of -infinity", async () => {
		const { database, store } = await openStore();
		for (const key of ["reported", "moved"]) {
			await store.schedule({
				processName: "saga",
				key,
				dueAt: at,
				payload: null,
			});
		}
		await database.pool.query(
			"UPDATE ddd_kit_deadline SET due_at = '-infinity', attempts = 9",
		);
		const { rows } = await database.pool.query(
			"SELECT delivery_id FROM ddd_kit_deadline ORDER BY sequence",
		);
		const earliest = { dueAt: new Date(-8.64e15) };

		expect(await store.markFailed(rows[0].delivery_id)).toMatchObject(earliest);
		expect(await store.moveToDeadLetters(rows[1].delivery_id)).toMatchObject(
			earliest,
		);
		expect(await store.deadLetters()).toMatchObject([earliest, earliest]);
		await database.teardown();
	});

	it("rejects an invalid dueAt and names the field", async () => {
		const { database, store } = await openStore();

		await expect(
			store.schedule({
				processName: "checkout",
				key: "o-1",
				dueAt: new Date("not a date"),
				payload: null,
			}),
		).rejects.toThrow(
			new TypeError(
				"PgDeadlineStore.schedule (checkout/o-1): dueAt must be a valid Date, got an invalid Date",
			),
		);
		await database.teardown();
	});

	it("postpones a deadline whose count of postponements is at the largest integer of the column", async () => {
		const { database, store } = await openStore();
		await store.schedule({
			processName: "saga",
			key: "order-1",
			dueAt: at,
			payload: null,
		});
		await database.pool.query(
			"UPDATE ddd_kit_deadline SET postponements = 2147483647",
		);
		const [due] = await store.due(at, 1);
		const later = new Date(at.getTime() + 60_000);

		await store.postpone(due?.deliveryId ?? "", later);

		expect(await store.due(at, 1)).toEqual([]);
		expect(await store.due(later, 1)).toMatchObject([
			{ postponements: 2_147_483_647 },
		]);
		await database.teardown();
	});

	it("counts a failure whose message holds a NUL byte", async () => {
		const { database, store } = await openStore();
		await store.schedule({
			processName: "saga",
			key: "order-1",
			dueAt: at,
			payload: null,
		});
		const [due] = await store.due(at, 1);

		await store.markFailed(
			due?.deliveryId ?? "",
			new Error("the broker said \u0000"),
		);

		expect(await store.due(at, 1)).toMatchObject([{ attempts: 1 }]);
		await database.teardown();
	});

	it("moves a deadline to the dead letters with an error whose message holds a NUL byte", async () => {
		const { database, store } = await openStore();
		await store.schedule({
			processName: "saga",
			key: "order-1",
			dueAt: at,
			payload: null,
		});
		const [due] = await store.due(at, 1);

		const deadLetter = await store.moveToDeadLetters(
			due?.deliveryId ?? "",
			new Error("the handler said \u0000"),
		);

		expect(deadLetter).toMatchObject({
			attempts: 1,
			lastError: "Error: the handler said \uFFFD",
		});
		await database.teardown();
	});

	it("moves a deadline to the dead letters at the tenth failure report by default", async () => {
		const { database, store } = await openStore();
		await store.schedule({
			processName: "saga",
			key: "order-1",
			dueAt: at,
			payload: null,
		});
		const [due] = await store.due(at, 1);
		const deadLetterOfReport: Array<string | undefined> = [];

		for (let report = 1; report <= 10; report++) {
			const deadLetter = await store.markFailed(
				due?.deliveryId ?? "",
				new Error("the broker is down"),
			);
			deadLetterOfReport.push(deadLetter?.key);
		}

		expect(deadLetterOfReport).toEqual([
			...Array.from({ length: 9 }, () => undefined),
			"order-1",
		]);
		await database.teardown();
	});

	it("rejects a payload that JSON does not keep and schedules nothing", async () => {
		const { database, store } = await openStore();

		await expect(
			store.schedule({
				processName: "saga",
				key: "order-1",
				dueAt: at,
				payload: { at: new Date(0) },
			}),
		).rejects.toThrow(/payload: \$\.at is not JSON-safe/);

		expect(await store.due(at, 1)).toEqual([]);
		await database.teardown();
	});

	it("joins the transaction of the store that the callback built", async () => {
		const { database, scope, store } = await openStore();

		await expect(
			scope.transactional(async (tx) => {
				await new PgDeadlineStore(tx).schedule({
					processName: "saga",
					key: "order-1",
					dueAt: at,
					payload: {},
				});
				expect(await store.due(at, 1)).toEqual([]);
				throw ROLLBACK;
			}),
		).rejects.toBe(ROLLBACK);

		expect(await store.due(at, 1)).toEqual([]);
		await database.teardown();
	});

	it("delivers through DeadlineProcessor and stops returning a delivered deadline", async () => {
		const { database, store } = await openStore();
		await store.schedule({
			processName: "saga",
			key: "order-1",
			dueAt: at,
			payload: { kind: "timeout" },
		});
		const delivered: unknown[] = [];
		const processor = new DeadlineProcessor<unknown>({
			store,
			deliveryTimeoutMs: 5_000,
			storageTimeoutMs: 5_000,
			handler: async (deadline) => {
				delivered.push(deadline.payload);
			},
			observers: {
				onDeliveryError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});

		await processor.drainOnce();

		expect(delivered).toEqual([{ kind: "timeout" }]);
		expect(await store.due(at, 1)).toEqual([]);
		await database.teardown();
	});

	it("moves a deadline to the dead letters through DeadlineProcessor at its first permanent failure", async () => {
		const { database, store } = await openStore();
		await store.schedule({
			processName: "saga",
			key: "order-1",
			dueAt: at,
			payload: { kind: "timeout" },
		});
		const deadLettered: unknown[] = [];
		const processor = new DeadlineProcessor<unknown>({
			store,
			deliveryTimeoutMs: 5_000,
			storageTimeoutMs: 5_000,
			handler: async () => {
				throw new Error("rejected");
			},
			classifyFailure: () => "permanent",
			observers: {
				onDeliveryError: () => {},
				onPollError: () => {},
				onDeadLetter: (deadline) => {
					deadLettered.push(deadline);
				},
			},
		});

		await processor.drainOnce();

		const expected = [
			{ key: "order-1", attempts: 1, lastError: "Error: rejected" },
		];
		expect(deadLettered).toMatchObject(expected);
		expect(await store.deadLetters()).toMatchObject(expected);
		expect(await store.due(at, 1)).toEqual([]);
		await database.teardown();
	});

	it("delivers a healthy deadline in the pass in which a full batch fails as transient", async () => {
		const { database, store } = await openStore();
		for (const key of ["sick-1", "sick-2", "healthy"]) {
			await store.schedule({
				processName: "saga",
				key,
				dueAt: at,
				payload: null,
			});
		}
		const delivered: string[] = [];
		const processor = new DeadlineProcessor<unknown>({
			store,
			batchSize: 2,
			deliveryTimeoutMs: 5_000,
			storageTimeoutMs: 5_000,
			classifyFailure: () => "transient",
			handler: async (deadline) => {
				if (deadline.key !== "healthy") {
					throw new Error("dependency unavailable");
				}
				delivered.push(deadline.key);
			},
			observers: {
				onDeliveryError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});

		const outcome = await processor.drainOnce();

		expect(delivered).toEqual(["healthy"]);
		expect(outcome).toBe("drained");
		await database.teardown();
	});

	it("delivers a new deadline at the poll interval while another deadline keeps failing as transient", async () => {
		const { database, store } = await openStore();
		await store.schedule({
			processName: "saga",
			key: "sick",
			dueAt: at,
			payload: null,
		});
		let sickFailures = 0;
		const delivered: string[] = [];
		const processor = new DeadlineProcessor<unknown>({
			store,
			pollIntervalMs: 20,
			baseDelayMs: 2_000,
			maxDelayMs: 2_000,
			redeliveryDelayMs: 20,
			maxRedeliveryDelayMs: 20,
			deliveryTimeoutMs: 5_000,
			storageTimeoutMs: 5_000,
			classifyFailure: () => "transient",
			handler: async (deadline) => {
				if (deadline.key === "sick") {
					sickFailures += 1;
					throw new Error("dependency unavailable");
				}
				delivered.push(deadline.key);
			},
			observers: {
				onDeliveryError: () => {},
				onPollError: () => {},
				onDeadLetter: () => {},
			},
		});
		const stop = new AbortController();
		const loop = processor.run(stop.signal);

		try {
			await vi.waitFor(() => expect(sickFailures).toBeGreaterThanOrEqual(3), {
				timeout: 1_500,
				interval: 10,
			});
			await store.schedule({
				processName: "saga",
				key: "healthy",
				dueAt: new Date(),
				payload: null,
			});
			await vi.waitFor(() => expect(delivered).toEqual(["healthy"]), {
				timeout: 1_000,
				interval: 10,
			});
		} finally {
			stop.abort();
			await loop;
			await database.teardown();
		}
	});

	it("keeps the scheduling order for an equal due time", async () => {
		const { database, store } = await openStore();
		for (const key of ["c", "a", "b"]) {
			await store.schedule({
				processName: "saga",
				key,
				dueAt: at,
				payload: {},
			});
		}

		const due = await store.due(at, 10);

		expect(due.map(({ key }) => key)).toEqual(["c", "a", "b"]);
		await database.teardown();
	});

	it("cancels a poll in the database when the deadline passes", async () => {
		const { database, store } = await openStore();
		const blocker = await database.pool.connect();
		await blocker.query("BEGIN");
		await blocker.query("LOCK TABLE ddd_kit_deadline IN ACCESS EXCLUSIVE MODE");

		await expect(
			store.due(at, 1, {
				signal: new AbortController().signal,
				deadlineAt: Date.now() + 100,
			}),
		).rejects.toMatchObject({ code: "57014" });

		await blocker.query("ROLLBACK");
		blocker.release();
		await database.teardown();
	});

	it.each([
		["no delivery attempts", 0],
		["NaN attempts", Number.NaN],
		["attempts that are not an integer", 1.5],
	])("rejects %s at construction", (_name, maxDeliveryAttempts) => {
		const executor: PgQueryExecutor = { query: async () => ({ rows: [] }) };

		expect(
			() => new PgDeadlineStore(executor, { maxDeliveryAttempts }),
		).toThrow(/maxDeliveryAttempts must be a positive integer/);
	});

	it("stops waiting for a hanging poll when the signal aborts", async () => {
		const hanging = fromPgPool({
			query: () => new Promise(() => {}),
			connect: () => new Promise(() => {}),
		} as unknown as Pool);
		const controller = new AbortController();
		const reason = new Error("the deadline passed");

		const poll = new PgDeadlineStore(hanging).due(at, 1, {
			signal: controller.signal,
			deadlineAt: Date.now() + 1_000,
		});
		controller.abort(reason);

		await expect(poll).rejects.toBe(reason);
	});
});
