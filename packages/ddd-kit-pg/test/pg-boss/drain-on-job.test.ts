import {
	createDomainEvent,
	DeadlineProcessor,
	type DomainEvent,
	OutboxDispatcher,
	type OutboxSink,
} from "@shirudo/ddd-kit";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { PgDeadlineStore } from "../../src/pg-deadline-store";
import { PgOutbox } from "../../src/pg-outbox";
import { fromPgPool } from "../../src/pg-pool-executor";
import { PgTransactionScope } from "../../src/pg-transaction-scope";
import { type IsolatedSchema, openIsolatedSchema } from "../isolated-schema";
import { drainOnJob } from "./drain-on-job";
import { type RunningPgBoss, startPgBoss } from "./running-pg-boss";

type ThingHappened = DomainEvent<"ThingHappened", unknown>;

const silent = {
	onPollError: () => {},
	onDispatchError: () => {},
	onDeliveryError: () => {},
	onDeadLetter: () => {},
};
const fastPolling = { pollingIntervalSeconds: 0.5 };

describe("drainOnJob", () => {
	let running: RunningPgBoss;
	let database: IsolatedSchema;

	beforeEach(async () => {
		running = await startPgBoss({ cronMonitorIntervalSeconds: 1 });
		database = await openIsolatedSchema();
	});

	afterEach(async () => {
		await running.teardown();
		await database.teardown();
	});

	const statesOfTheJobs = async (queue: string) =>
		(await running.boss.findJobs(queue)).map((job) => job.state).sort();

	async function openOutbox(options: { claim?: { leaseMs: number } } = {}) {
		await database.applySql("outbox.sql");
		const outbox = new PgOutbox<ThingHappened>({
			pool: database.pool,
			...options,
		});
		const scope = new PgTransactionScope(database.pool);
		const addEvents = (...eventIds: string[]) =>
			scope.transactional((tx) =>
				outbox.add(
					eventIds.map((eventId) => ({
						event: createDomainEvent("ThingHappened", {}, { eventId }),
						// One aggregate per event: a claim holds back the later events
						// of an aggregate, and these tests need events that do not wait.
						source: { aggregateType: "Thing", aggregateId: eventId },
						position: { aggregateVersion: 1, commitSequence: 0, commitSize: 1 },
					})),
					tx,
				),
			);
		const dispatcherTo = (
			sink: OutboxSink<ThingHappened>,
			pace: {
				redeliveryDelayMs?: number;
				maxTransientRedeliveryDelayMs?: number;
			} = {},
		) =>
			new OutboxDispatcher<ThingHappened>({
				outbox,
				sink,
				observers: silent,
				batchSize: 1,
				...pace,
			});
		return { outbox, addEvents, dispatcherTo };
	}

	it("delivers a pending outbox event when a job arrives", async () => {
		const { outbox, addEvents, dispatcherTo } = await openOutbox();
		await addEvents("event-1");
		const delivered: string[] = [];
		const dispatcher = dispatcherTo({
			publish: async (record) => {
				delivered.push(record.event.eventId);
			},
		});
		await running.boss.createQueue("drain-outbox");
		await running.boss.work(
			"drain-outbox",
			fastPolling,
			drainOnJob(dispatcher),
		);

		await running.boss.send("drain-outbox");

		await expect
			.poll(() => statesOfTheJobs("drain-outbox"), { timeout: 4_000 })
			.toEqual(["completed"]);
		expect(delivered).toEqual(["event-1"]);
		expect(await outbox.getPending()).toEqual([]);
	});

	it("delivers a due deadline when a schedule sends the job", async () => {
		await database.applySql("deadline.sql");
		const store = new PgDeadlineStore<{ kind: string }>(
			fromPgPool(database.pool),
		);
		await store.schedule({
			processName: "saga",
			key: "order-1",
			dueAt: new Date(Date.now() - 1_000),
			payload: { kind: "timeout" },
		});
		const delivered: unknown[] = [];
		const processor = new DeadlineProcessor<{ kind: string }>({
			store,
			handler: async (deadline) => {
				delivered.push(deadline.payload);
			},
			observers: silent,
		});
		await running.boss.createQueue("drain-deadlines");
		await running.boss.work(
			"drain-deadlines",
			fastPolling,
			drainOnJob(processor),
		);

		await running.boss.schedule("drain-deadlines", "* * * * * *", null, {
			precision: "second",
		});

		await expect
			.poll(() => delivered, { timeout: 4_000 })
			.toEqual([{ kind: "timeout" }]);
		expect(await store.due(new Date(), 1)).toEqual([]);
	});

	it("delivers each event one time when two jobs drain one claiming outbox at the same time", async () => {
		const { outbox, addEvents, dispatcherTo } = await openOutbox({
			claim: { leaseMs: 120_000 },
		});
		await addEvents("event-1", "event-2", "event-3");
		const delivered: string[] = [];
		let aPassWaits = false;
		let releaseTheWaitingPass = () => {};
		const theOtherPassEnded = new Promise<void>((resolve) => {
			releaseTheWaitingPass = resolve;
		});
		// The first publication waits, so its pass holds a claim while the
		// other job drains the rest of the outbox.
		const sink: OutboxSink<ThingHappened> = {
			publish: async (record) => {
				if (!aPassWaits) {
					aPassWaits = true;
					await theOtherPassEnded;
				}
				delivered.push(record.event.eventId);
			},
		};
		await running.boss.createQueue("drain-outbox");
		// Two dispatchers stand for two processes. One dispatcher runs one pass
		// at a time and needs no claim.
		await running.boss.work(
			"drain-outbox",
			fastPolling,
			drainOnJob(dispatcherTo(sink)),
		);
		await running.boss.work(
			"drain-outbox",
			fastPolling,
			drainOnJob(dispatcherTo(sink)),
		);

		await running.boss.send("drain-outbox");
		await running.boss.send("drain-outbox");
		await expect
			.poll(() => statesOfTheJobs("drain-outbox"), { timeout: 4_000 })
			.toEqual(["active", "completed"]);
		const deliveredByTheOtherPass = [...delivered];
		releaseTheWaitingPass();

		await expect
			.poll(() => statesOfTheJobs("drain-outbox"), { timeout: 4_000 })
			.toEqual(["completed", "completed"]);
		expect(deliveredByTheOtherPass).toHaveLength(2);
		expect([...delivered].sort()).toEqual(["event-1", "event-2", "event-3"]);
		expect(await outbox.getPending()).toEqual([]);
	});

	it("delivers an event that a commit stored after the last read of a pass, when a second job of the same worker arrives during that pass", async () => {
		const { outbox, addEvents, dispatcherTo } = await openOutbox();
		let releaseFirstRead = () => {};
		const firstReadMayReturn = new Promise<void>((resolve) => {
			releaseFirstRead = resolve;
		});
		let firstReadTookItsPage = () => {};
		const firstReadTaken = new Promise<void>((resolve) => {
			firstReadTookItsPage = resolve;
		});
		let reads = 0;
		const readPending = outbox.getPending.bind(outbox);
		outbox.getPending = async (...args: Parameters<typeof readPending>) => {
			reads += 1;
			const page = await readPending(...args);
			if (reads === 1) {
				firstReadTookItsPage();
				await firstReadMayReturn;
			}
			return page;
		};
		const delivered: string[] = [];
		const drain = drainOnJob(
			dispatcherTo({
				publish: async (record) => {
					delivered.push(record.event.eventId);
				},
			}),
		);
		let startedJobs = 0;
		await running.boss.createQueue("drain-outbox");
		await running.boss.work(
			"drain-outbox",
			{ ...fastPolling, localConcurrency: 2 },
			(jobs) => {
				startedJobs += 1;
				return drain(jobs);
			},
		);
		await running.boss.send("drain-outbox");
		await firstReadTaken;
		await addEvents("event-1");

		await running.boss.send("drain-outbox");
		await expect.poll(() => startedJobs, { timeout: 4_000 }).toBe(2);
		releaseFirstRead();

		await expect
			.poll(() => statesOfTheJobs("drain-outbox"), { timeout: 4_000 })
			.toEqual(["completed", "completed"]);
		expect(delivered).toEqual(["event-1"]);
		expect(await outbox.getPending()).toEqual([]);
	});

	it("fails the job when the pass stopped, so that a retry of pg-boss after the redelivery delay delivers the event", async () => {
		const { addEvents, dispatcherTo } = await openOutbox();
		await addEvents("event-1");
		const publications: string[] = [];
		const dispatcher = dispatcherTo(
			{
				publish: async () => {
					publications.push(
						publications.length === 0 ? "rejected" : "delivered",
					);
					if (publications.length === 1) throw new Error("the broker is down");
				},
			},
			{ redeliveryDelayMs: 200 },
		);
		// The retry delay of the queue is 1 second, so the retry runs after the
		// redelivery delay of the record.
		await running.boss.createQueue("drain-outbox", {
			retryLimit: 1,
			retryDelay: 1,
		});
		await running.boss.work(
			"drain-outbox",
			fastPolling,
			drainOnJob(dispatcher),
		);

		await running.boss.send("drain-outbox");

		await expect
			.poll(() => statesOfTheJobs("drain-outbox"), { timeout: 4_000 })
			.toEqual(["completed"]);
		const [job] = await running.boss.findJobs("drain-outbox");
		expect(job?.retryCount).toBe(1);
		expect(publications).toEqual(["rejected", "delivered"]);
	});

	it("completes a retry of pg-boss that runs before the end of the redelivery delay, and delivers nothing", async () => {
		const { outbox, addEvents, dispatcherTo } = await openOutbox();
		await addEvents("event-1");
		let publications = 0;
		const dispatcher = dispatcherTo(
			{
				publish: async () => {
					publications += 1;
					throw new Error("the broker is down");
				},
			},
			{ redeliveryDelayMs: 60_000, maxTransientRedeliveryDelayMs: 60_000 },
		);
		await running.boss.createQueue("drain-outbox", { retryLimit: 1 });
		await running.boss.work(
			"drain-outbox",
			fastPolling,
			drainOnJob(dispatcher),
		);

		await running.boss.send("drain-outbox");

		await expect
			.poll(() => statesOfTheJobs("drain-outbox"), { timeout: 4_000 })
			.toEqual(["completed"]);
		const [job] = await running.boss.findJobs("drain-outbox");
		expect(job?.retryCount).toBe(1);
		expect(publications).toBe(1);
		expect(await outbox.deadLetters()).toEqual([]);
	});

	it("completes a job that arrives during a pause of the dispatcher, and delivers nothing", async () => {
		const { outbox, addEvents } = await openOutbox();
		await addEvents("event-1", "event-2");
		let publications = 0;
		const dispatcher = new OutboxDispatcher<ThingHappened>({
			outbox,
			sink: {
				publish: async () => {
					publications += 1;
					throw new Error("the receiver limits the rate");
				},
			},
			observers: silent,
			classifyFailure: () => ({
				kind: "transient",
				redeliveryDelayMs: 60_000,
				pausesWorker: true,
			}),
		});
		await dispatcher.drainOnce();
		await running.boss.createQueue("drain-outbox", { retryLimit: 0 });
		await running.boss.work(
			"drain-outbox",
			fastPolling,
			drainOnJob(dispatcher),
		);

		await running.boss.send("drain-outbox");

		await expect
			.poll(() => statesOfTheJobs("drain-outbox"), { timeout: 4_000 })
			.toEqual(["completed"]);
		expect(publications).toBe(1);
	});

	it("leaves the job failed when the pass stopped and the queue allows no retry", async () => {
		const { outbox, addEvents, dispatcherTo } = await openOutbox();
		await addEvents("event-1");
		const dispatcher = dispatcherTo(
			{
				publish: async () => {
					throw new Error("the broker is down");
				},
			},
			{ redeliveryDelayMs: 200 },
		);
		await running.boss.createQueue("drain-outbox", { retryLimit: 0 });
		await running.boss.work(
			"drain-outbox",
			fastPolling,
			drainOnJob(dispatcher),
		);

		await running.boss.send("drain-outbox");

		await expect
			.poll(() => statesOfTheJobs("drain-outbox"), { timeout: 4_000 })
			.toEqual(["failed"]);
		await expect
			.poll(async () =>
				(await outbox.getPending()).map((record) => record.event.eventId),
			)
			.toEqual(["event-1"]);
	});

	it("ends the pass without an acknowledgement when pg-boss expires the job", async () => {
		const { outbox, addEvents, dispatcherTo } = await openOutbox();
		await addEvents("event-1");
		const abortsSeenByTheSink: unknown[] = [];
		const dispatcher = dispatcherTo({
			publish: (_record, context) =>
				new Promise((_resolve, reject) => {
					context.signal.addEventListener("abort", () => {
						abortsSeenByTheSink.push(context.signal.reason);
						reject(context.signal.reason);
					});
				}),
		});
		await running.boss.createQueue("drain-outbox", {
			retryLimit: 0,
			expireInSeconds: 1,
		});
		await running.boss.work(
			"drain-outbox",
			fastPolling,
			drainOnJob(dispatcher),
		);

		await running.boss.send("drain-outbox");

		await expect
			.poll(() => statesOfTheJobs("drain-outbox"), { timeout: 4_000 })
			.toEqual(["failed"]);
		await expect
			.poll(() => abortsSeenByTheSink, { timeout: 4_000 })
			.toHaveLength(1);
		const pending = await outbox.getPending();
		expect(
			pending.map((record) => [record.event.eventId, record.attempts]),
		).toEqual([["event-1", 0]]);
	});
});
