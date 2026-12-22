import {
	createDomainEvent,
	createIntegrationMessage,
	encodeIntegrationMessage,
} from "@shirudo/ddd-kit";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	inject,
	it,
} from "vite-plus/test";
import { PgDeadlineStore } from "../src/pg-deadline-store";
import { PgOutbox } from "../src/pg-outbox";
import { fromPgPool } from "../src/pg-pool-executor";
import { PgTransactionScope } from "../src/pg-transaction-scope";
import { type IsolatedSchema, openIsolatedSchema } from "./isolated-schema";
import { type RunningPgBoss, startPgBoss } from "./pg-boss/running-pg-boss";
import { RecoveryDiagnostics } from "./recovery-diagnostics";
import { WorkerProcess } from "./worker-process/worker-process";
import type { HoldPoint, WorkerTask } from "./worker-process/worker-protocol";

type TaskOf<Role extends WorkerTask["role"]> = Omit<
	Extract<WorkerTask, { role: Role }>,
	"role" | "postgresUri" | "schema"
>;

describe("a worker process that dies or stops during a delivery", {
	timeout: 60_000,
}, () => {
	let database: IsolatedSchema;
	let workers: WorkerProcess[];
	let diagnostics: RecoveryDiagnostics;

	beforeEach(async () => {
		workers = [];
		diagnostics = new RecoveryDiagnostics();
		database = await openIsolatedSchema();
		for (const file of ["idempotency.sql", "outbox.sql", "deadline.sql"]) {
			await database.applySql(file);
		}
		// No unique key: a second effect must be visible.
		await database.pool.query(
			"CREATE TABLE effect (position bigserial PRIMARY KEY, delivery text NOT NULL)",
		);
	});

	afterEach(async ({ task }) => {
		await Promise.all(workers.map((worker) => worker.kill()));
		await diagnostics.writeTo(`${task.name.replaceAll(/\W+/g, "-")}.json`, {
			state: task.result?.state,
			errors: task.result?.errors?.map(({ name, message }) => ({
				name,
				message,
			})),
			reports: workers.map((worker) => worker.reports),
		});
		await database.teardown();
	});

	function startWorker<Role extends WorkerTask["role"]>(
		role: Role,
		task: TaskOf<Role>,
	): WorkerProcess {
		const worker = new WorkerProcess({
			...task,
			role,
			postgresUri: inject("postgresUri"),
			schema: database.name,
		} as unknown as WorkerTask);
		workers.push(worker);
		return worker;
	}

	const untilHeld = (worker: WorkerProcess, { delivery, at }: HoldPoint) =>
		diagnostics.waitFor(
			`a worker holds ${delivery} ${at}`,
			async () => worker.hasReported({ type: "holds", delivery }),
			Boolean,
		);

	const effects = async (): Promise<string[]> =>
		(
			await database.pool.query("SELECT delivery FROM effect ORDER BY position")
		).rows.map(({ delivery }) => delivery);

	describe("a pg-boss consumer", () => {
		let running: RunningPgBoss;
		const queues = ["digest", "audit"] as const;

		beforeEach(async () => {
			running = await startPgBoss({
				superviseIntervalSeconds: 1,
				monitorIntervalSeconds: 1,
			});
			for (const queue of queues) {
				await running.boss.createQueue(queue, {
					expireInSeconds: 2,
					retryLimit: 30,
					retryDelay: 1,
				});
			}
		});

		afterEach(async () => {
			await Promise.all(workers.map((worker) => worker.kill()));
			await running.teardown();
		});

		/** Sends one message to each consumer, and returns the id of the message. */
		async function sendMessage(): Promise<string> {
			const message = createIntegrationMessage(
				{
					event: createDomainEvent("NoteWritten", {}),
					source: { aggregateType: "Note", aggregateId: "note-1" },
					position: {
						aggregateVersion: 1,
						commitSequence: 0,
						commitSize: 1,
						previousEventfulAggregateVersion: null,
					},
				},
				() => ({ type: "note.written", version: 1, payload: {} }),
			);
			for (const queue of queues) {
				await running.boss.send(
					queue,
					{ body: encodeIntegrationMessage(message) },
					{ id: message.messageId },
				);
			}
			return message.messageId;
		}

		/**
		 * A worker that the test suspends handles one queue. A suspended process
		 * could otherwise keep a transaction of the other queue open.
		 */
		const startConsumer = (options: Partial<TaskOf<"job consumer">> = {}) =>
			startWorker("job consumer", {
				bossSchema: running.schema,
				queues,
				...options,
			});
		const jobOf = (queue: string, messageId: string) =>
			running.boss.getJobById(queue, messageId);
		const untilCompleted = (step: string, messageId: string) =>
			diagnostics.waitFor(
				step,
				() => Promise.all(queues.map((queue) => jobOf(queue, messageId))),
				(jobs) => jobs.every((job) => job?.state === "completed"),
			);
		const eachConsumerOf = (...messageIds: string[]) =>
			messageIds
				.flatMap((id) => queues.map((queue) => `${queue}:${id}`))
				.sort();

		it.each([
			["before the commit", 0],
			["after the commit", 1],
		] as const)(
			"gives one effect for each consumer when a worker dies %s",
			async (at, durableEffects) => {
				const messageId = await sendMessage();
				const hold = { delivery: `digest:${messageId}`, at };
				const worker = startConsumer({ hold, queues: ["digest"] });
				await untilHeld(worker, hold);
				expect(await effects()).toHaveLength(durableEffects);

				await worker.kill();
				const replacement = startConsumer();
				await untilCompleted("the replacement completed the jobs", messageId);

				expect((await effects()).sort()).toEqual(eachConsumerOf(messageId));
				expect(
					replacement.hasReported({
						type: "applied",
						delivery: hold.delivery,
						replayed: durableEffects === 1,
					}),
				).toBe(true);
			},
		);

		it("ignores the late acknowledgement of a worker that stopped after the commit", async () => {
			const messageId = await sendMessage();
			const hold = {
				delivery: `digest:${messageId}`,
				at: "after the commit",
			} as const;
			const worker = startConsumer({ hold, queues: ["digest"] });
			await untilHeld(worker, hold);
			worker.suspend();
			const replacement = startConsumer();
			await untilCompleted("the replacement completed the jobs", messageId);
			const unrelated = await sendMessage();
			await untilCompleted("an unrelated message completed", unrelated);
			await replacement.kill();
			const completedJob = await jobOf("digest", messageId);

			worker.resume();
			worker.release();
			startConsumer({ queues: ["audit"] });
			// The worker settles the held job before it fetches this one.
			const later = await sendMessage();
			await untilCompleted("the resumed worker completed a later job", later);

			expect(await jobOf("digest", messageId)).toEqual(completedJob);
			expect((await effects()).sort()).toEqual(
				eachConsumerOf(messageId, unrelated, later),
			);
		});

		it("holds back only the key of a worker that stopped before the commit", async () => {
			const messageId = await sendMessage();
			const hold = {
				delivery: `digest:${messageId}`,
				at: "before the commit",
			} as const;
			const worker = startConsumer({ hold, queues: ["digest"] });
			await untilHeld(worker, hold);
			worker.suspend();
			startConsumer();
			const unrelated = await sendMessage();
			await untilCompleted("an unrelated message completed", unrelated);
			await diagnostics.waitFor(
				"the replacement tried the held message again",
				() => jobOf("digest", messageId),
				(job) => (job?.retryCount ?? 0) >= 2,
			);
			expect(await effects()).not.toContain(hold.delivery);

			worker.resume();
			worker.release();
			await untilCompleted("the held message completed", messageId);

			expect((await effects()).sort()).toEqual(
				eachConsumerOf(messageId, unrelated),
			);
		});

		it("frees the key of a stopped worker with idle_in_transaction_session_timeout", async () => {
			const messageId = await sendMessage();
			const hold = {
				delivery: `digest:${messageId}`,
				at: "before the commit",
			} as const;
			const worker = startConsumer({
				hold,
				queues: ["digest"],
				idleInTransactionTimeoutMs: 1_000,
			});
			await untilHeld(worker, hold);
			worker.suspend();
			startConsumer();
			await untilCompleted("the replacement completed the jobs", messageId);

			worker.resume();
			worker.release();
			await diagnostics.waitFor(
				"the resumed worker failed",
				async () => worker.hasReported({ type: "delivery failed" }),
				Boolean,
			);

			expect((await effects()).sort()).toEqual(eachConsumerOf(messageId));
		});
	});

	describe("a dispatcher of an ordered outbox", () => {
		const events = ["a1", "a2", "a3", "b1"];

		beforeEach(() => addEvents(events));

		/** The id of an event names its source and its version. */
		async function addEvents(eventIds: readonly string[]): Promise<void> {
			const outbox = new PgOutbox({ pool: database.pool });
			await new PgTransactionScope(database.pool).transactional((tx) =>
				outbox.add(
					eventIds.map((eventId) => ({
						event: createDomainEvent("ThingHappened", {}, { eventId }),
						source: { aggregateType: "Thing", aggregateId: eventId.charAt(0) },
						position: {
							aggregateVersion: Number(eventId.charAt(1)),
							commitSequence: 0,
							commitSize: 1,
						},
					})),
					tx,
				),
			);
		}

		const rowOf = async (eventId: string) =>
			(
				await database.pool.query(
					"SELECT status, attempts, claim_count FROM ddd_kit_outbox WHERE event_id = $1",
					[eventId],
				)
			).rows[0];
		const untilDispatched = () =>
			diagnostics.waitFor(
				"the outbox is empty",
				async () =>
					(
						await database.pool.query(
							"SELECT event_id FROM ddd_kit_outbox WHERE status <> 'dispatched'",
						)
					).rows,
				(rows) => rows.length === 0,
			);
		const expectOneEffectInOrder = async (eventIds: readonly string[]) => {
			const delivered = await effects();
			const ofSourceA = (event: string) => event.startsWith("a");
			expect([...delivered].sort()).toEqual([...eventIds].sort());
			expect(delivered.filter(ofSourceA)).toEqual(eventIds.filter(ofSourceA));
		};

		it("delivers an unrelated event, and holds back a later event of a source whose dispatcher died", async () => {
			const hold = { delivery: "a1", at: "after the commit" } as const;
			const worker = startWorker("outbox dispatcher", { hold, leaseMs: 3_000 });
			await untilHeld(worker, hold);
			await worker.kill();

			await addEvents(["a4", "c1"]);
			startWorker("outbox dispatcher", { leaseMs: 3_000 });
			await diagnostics.waitFor(
				"the unrelated event has its effect",
				effects,
				(delivered) => delivered.includes("c1"),
			);
			await untilDispatched();

			await expectOneEffectInOrder([...events, "a4", "c1"]);
		});

		it("ignores the late failure report of a dispatcher whose claim expired", async () => {
			const hold = { delivery: "a1", at: "after the commit" } as const;
			const worker = startWorker("outbox dispatcher", {
				hold,
				leaseMs: 1_000,
				failsHeldDelivery: true,
			});
			await untilHeld(worker, hold);
			worker.suspend();
			const replacement = startWorker("outbox dispatcher", {
				hold,
				leaseMs: 60_000,
			});
			await untilHeld(replacement, hold);
			const claimed = await rowOf("a1");

			worker.resume();
			worker.release();
			await diagnostics.waitFor(
				"the resumed dispatcher reported its failure",
				async () =>
					worker.hasReported({ type: "delivery failed" }) &&
					worker.hasReported({ type: "pass ended" }),
				Boolean,
			);

			expect(claimed).toMatchObject({ status: "pending", attempts: 0 });
			expect(await rowOf("a1")).toEqual(claimed);
			replacement.release();
			await untilDispatched();
			await expectOneEffectInOrder(events);
		});
	});

	describe("a deadline poller", () => {
		beforeEach(async () => {
			await new PgDeadlineStore<string>(fromPgPool(database.pool)).schedule({
				processName: "reminder",
				key: "order-1",
				dueAt: new Date(Date.now() - 1_000),
				payload: "reminder",
			});
		});

		const hold = { delivery: "reminder", at: "after the commit" } as const;
		const untilNoDeadlineIsLeft = () =>
			diagnostics.waitFor(
				"no deadline is left",
				async () =>
					(await database.pool.query("SELECT FROM ddd_kit_deadline")).rowCount,
				(count) => count === 0,
			);

		it("gives one effect when the poller dies before its acknowledgement", async () => {
			const worker = startWorker("deadline poller", { hold });
			await untilHeld(worker, hold);

			await worker.kill();
			startWorker("deadline poller", {});
			await untilNoDeadlineIsLeft();

			expect(await effects()).toEqual(["reminder"]);
		});

		it("delivers a deadline two times when two pollers run, and the key keeps one effect", async () => {
			const first = startWorker("deadline poller", { hold });
			await untilHeld(first, hold);

			const second = startWorker("deadline poller", {});
			await untilNoDeadlineIsLeft();

			expect(first.hasReported({ type: "applied", replayed: false })).toBe(
				true,
			);
			expect(second.hasReported({ type: "applied", replayed: true })).toBe(
				true,
			);
			expect(await effects()).toEqual(["reminder"]);
		});
	});
});
