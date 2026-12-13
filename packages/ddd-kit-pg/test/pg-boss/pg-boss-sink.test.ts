import {
	createDomainEvent,
	createIntegrationMessage,
	type DomainEvent,
	decodeIntegrationMessage,
	OutboxDispatcher,
	type OutboxRecord,
} from "@shirudo/ddd-kit";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { PgOutbox } from "../../src/pg-outbox";
import { fromPgPool } from "../../src/pg-pool-executor";
import { PgTransactionScope } from "../../src/pg-transaction-scope";
import { type IsolatedSchema, openIsolatedSchema } from "../isolated-schema";
import { type IntegrationMessageJob, pgBossSink } from "./pg-boss-sink";
import { type RunningPgBoss, startPgBoss } from "./running-pg-boss";

type NoteWritten = DomainEvent<"NoteWritten", { text: string }>;

const silent = {
	onPollError: () => {},
	onDispatchError: () => {},
	onDeadLetter: () => {},
};
const fastPolling = { pollingIntervalSeconds: 0.5 };
const withinFiveSeconds = () => ({
	signal: new AbortController().signal,
	deadlineAt: Date.now() + 5_000,
});

describe("pgBossSink", () => {
	let running: RunningPgBoss;
	let database: IsolatedSchema;
	let outbox: PgOutbox<NoteWritten>;

	beforeEach(async () => {
		running = await startPgBoss();
		database = await openIsolatedSchema();
		await database.applySql("outbox.sql");
		outbox = new PgOutbox<NoteWritten>({ pool: database.pool });
	});

	afterEach(async () => {
		await running.teardown();
		await database.teardown();
	});

	const sink = () =>
		pgBossSink<NoteWritten>({
			boss: running.boss,
			queue: "notes",
			executor: fromPgPool(database.pool),
			toMessage: (record) =>
				createIntegrationMessage(record, (event) => ({
					type: "note.written",
					version: 1,
					payload: event.payload,
				})),
		});

	/** Commits one event per text, as the next versions of one aggregate. */
	async function commitNotes(aggregateId: string, ...texts: string[]) {
		const scope = new PgTransactionScope(database.pool);
		await scope.transactional((tx) =>
			outbox.add(
				texts.map((text, index) => ({
					event: createDomainEvent("NoteWritten", { text }),
					source: { aggregateType: "Note", aggregateId },
					position: {
						aggregateVersion: index + 1,
						commitSequence: 0,
						commitSize: 1,
					},
				})),
				tx,
			),
		);
	}

	const pendingRecord = async (): Promise<OutboxRecord<NoteWritten>> => {
		const [record] = await outbox.getPending(1);
		if (record === undefined)
			throw new Error("the outbox has no pending event");
		return record;
	};

	/** Holds a lock that blocks each statement on the table until the release. */
	async function lockTable(table: string): Promise<() => Promise<void>> {
		const session = await database.pool.connect();
		await session.query("BEGIN");
		await session.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
		return async () => {
			await session.query("ROLLBACK");
			session.release();
		};
	}

	const after = (milliseconds: number) =>
		new Promise<"no outcome">((resolve) =>
			setTimeout(() => resolve("no outcome"), milliseconds),
		);

	const textOf = (job: { data: IntegrationMessageJob }) =>
		(decodeIntegrationMessage(job.data.body).payload as { text: string }).text;

	it("gives a worker the events of one aggregate in their order, also when the first event fails one time", async () => {
		await commitNotes("note-1", "first", "second", "third");
		await commitNotes("note-2", "other");
		await running.boss.createQueue("notes", {
			policy: "key_strict_fifo",
			retryLimit: 1,
			retryDelay: 1,
		});
		const dispatcher = new OutboxDispatcher<NoteWritten>({
			outbox,
			sink: sink(),
			observers: silent,
		});
		const attempts: string[] = [];
		const handled: string[] = [];
		await running.boss.work<IntegrationMessageJob>(
			"notes",
			fastPolling,
			async ([job]) => {
				if (job === undefined) return;
				const text = textOf(job);
				attempts.push(text);
				if (text === "first" && job.retryCount === 0) {
					throw new Error("the first attempt fails");
				}
				handled.push(text);
			},
		);

		expect(await dispatcher.drainOnce()).toBe("drained");

		await expect.poll(() => handled, { timeout: 15_000 }).toHaveLength(4);
		expect(handled.filter((text) => text !== "other")).toEqual([
			"first",
			"second",
			"third",
		]);
		// The other aggregate does not wait for the retry of the first event.
		expect(attempts.indexOf("other")).toBeLessThan(
			attempts.lastIndexOf("first"),
		);
	}, 20_000);

	it("creates no second job when the dispatcher publishes an event again", async () => {
		await commitNotes("note-1", "first");
		await running.boss.createQueue("notes", { policy: "key_strict_fifo" });
		const record = await pendingRecord();
		await sink().publish(record, withinFiveSeconds());

		await sink().publish(record, withinFiveSeconds());

		const jobs = await running.boss.findJobs("notes");
		expect(jobs.map((job) => job.id)).toEqual([record.event.eventId]);
	});

	it("rejects the publication when the policy of the queue refuses the job", async () => {
		await commitNotes("note-1", "first", "second");
		// A queue with the policy short holds one queued job per key.
		await running.boss.createQueue("notes", { policy: "short" });
		const [first, second] = await outbox.getPending(2);
		if (first === undefined || second === undefined) {
			throw new Error("the outbox has two pending events");
		}
		await sink().publish(first, withinFiveSeconds());

		const publication = sink().publish(second, withinFiveSeconds());

		await expect(publication).rejects.toMatchObject({ code: "JOB_REFUSED" });
		expect(await running.boss.findJobs("notes")).toHaveLength(1);
	});

	it("ends a send at the deadline of the publication, and the database runs no statement of it after that", async () => {
		await commitNotes("note-1", "first");
		await running.boss.createQueue("notes", { policy: "key_strict_fifo" });
		const record = await pendingRecord();
		const jobTable = `${running.schema}.job`;
		const releaseTheJobTable = await lockTable(jobTable);
		const startedAt = Date.now();

		const publication = sink()
			.publish(record, {
				signal: new AbortController().signal,
				deadlineAt: startedAt + 500,
			})
			.then(
				() => "sent",
				(error: { code?: string }) => error.code,
			);
		const outcome = await Promise.race([publication, after(3_000)]);
		const waiting = await database.pool.query(
			"SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1",
			[`%${jobTable}%`],
		);
		await releaseTheJobTable();

		// 57014: the database cancelled the statement at its timeout.
		expect(outcome).toBe("57014");
		expect(waiting.rows).toEqual([]);
		expect(await running.boss.findJobs("notes")).toEqual([]);
	});

	it("leaves the event in the outbox when a send fails, and the next pass delivers it", async () => {
		await commitNotes("note-1", "first");
		const dispatcher = new OutboxDispatcher<NoteWritten>({
			outbox,
			sink: sink(),
			observers: silent,
			redeliveryDelayMs: 0,
		});

		// The queue does not exist yet, so pg-boss rejects the send.
		const failedPass = await dispatcher.drainOnce();
		const pendingAfterTheFailure = await outbox.getPending();
		await running.boss.createQueue("notes", { policy: "key_strict_fifo" });
		const nextPass = await dispatcher.drainOnce();

		expect(failedPass).toBe("stopped");
		expect(pendingAfterTheFailure).toHaveLength(1);
		expect(nextPass).toBe("drained");
		expect(await running.boss.findJobs("notes")).toHaveLength(1);
		expect(await outbox.getPending()).toEqual([]);
	});
});
