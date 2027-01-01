import type { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import {
	createDomainEvent,
	createIntegrationMessage,
	DeadlineProcessor,
	type DomainEvent,
	OutboxDispatcher,
	outboxWriterAcceptingEventLoss,
	type TransactionScope,
	withIdempotentCommit,
} from "@shirudo/ddd-kit";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import { PgBoss } from "pg-boss";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { PgDeadlineStore } from "../src/pg-deadline-store";
import { PgIdempotencyStore } from "../src/pg-idempotency-store";
import { PgOutbox } from "../src/pg-outbox";
import { fromPgPool } from "../src/pg-pool-executor";
import type { PgQueryExecutor } from "../src/pg-query-executor";
import { PgTransactionScope } from "../src/pg-transaction-scope";
import { integrationMessageJobHandler } from "./pg-boss/integration-message-job-handler";
import { type IntegrationMessageJob, pgBossSink } from "./pg-boss/pg-boss-sink";
import { openPostgresFaultProxy } from "./postgres-fault-proxy";
import { RecoveryDiagnostics } from "./recovery-diagnostics";
import {
	type RestartablePostgres,
	startRestartablePostgres,
} from "./restartable-postgres";

type NoteWritten = DomainEvent<"NoteWritten", { text: string }>;

const POOL_SIZE = 4;
/**
 * pg-boss tries a lost acknowledgement again after 0.25 s and after 1 s more.
 * A longer downtime makes sure that the acknowledgement is lost.
 */
const DOWNTIME_MS = 3_000;
const TEST_TIMEOUT_MS = 90_000;

describe("an abrupt restart of PostgreSQL", () => {
	let postgres: RestartablePostgres;
	let pool: Pool;
	let diagnostics: RecoveryDiagnostics;
	let interruption: Interruption;
	/** The clients of `pool` that did not see the end of their connection. */
	let connectedClients: Set<PoolClient>;

	beforeAll(async () => {
		postgres = await startRestartablePostgres();
	});

	afterAll(() => postgres?.stop());

	const openPool = (config: PoolConfig) => {
		const opened = new Pool({
			...config,
			max: POOL_SIZE,
			connectionTimeoutMillis: 2_000,
		});
		opened.on("error", (error) => diagnostics.sawError("idle client", error));
		return opened;
	};

	beforeEach(async () => {
		diagnostics = new RecoveryDiagnostics();
		interruption = new Interruption();
		connectedClients = new Set();
		pool = openPool({ connectionString: postgres.uri });
		pool.on("connect", (client) => {
			connectedClients.add(client);
			// `@types/pg` declares only some events of the driver.
			(client as EventEmitter).once("end", () =>
				connectedClients.delete(client),
			);
		});
		await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
		for (const file of ["idempotency.sql", "outbox.sql", "deadline.sql"]) {
			const url = new URL(`../sql/${file}`, import.meta.url);
			await pool.query(await readFile(url, "utf8"));
		}
		// No unique key: a second effect must be visible.
		await pool.query(
			"CREATE TABLE effect (position bigserial PRIMARY KEY, name text NOT NULL)",
		);
	});

	afterEach(async ({ task }) => {
		// A write that waits keeps its connection, and the pool cannot end.
		interruption.end();
		const errors = task.result?.errors?.map(({ name, message }) => ({
			name,
			message,
		}));
		await diagnostics.writeTo(
			`${task.name.replaceAll(/\W+/g, "-")}.json`,
			errors === undefined
				? { state: "passed" }
				: { state: "failed", errors, postgresLog: await postgres.logTail() },
		);
		await pool.end();
	});

	const effects = async (): Promise<string[]> =>
		(await pool.query("SELECT name FROM effect ORDER BY position")).rows.map(
			({ name }) => name,
		);

	/** Adds one effect, one time for its name. */
	const addEffectOnce = (
		name: string,
		beforeCommit: () => Promise<void> = async () => {},
		scope: TransactionScope<PgQueryExecutor> = new PgTransactionScope(pool),
	) =>
		withIdempotentCommit(
			{
				scope,
				outbox: outboxWriterAcceptingEventLoss(),
				idempotency: new PgIdempotencyStore(),
			},
			{ key: name, fingerprint: name },
			async (tx) => {
				await tx.query("INSERT INTO effect (name) VALUES ($1)", [name]);
				await beforeCommit();
			},
		);

	/** Kills PostgreSQL during the held work, then starts it again. */
	async function restart() {
		await postgres.kill();
		diagnostics.mark("PostgreSQL killed");
		// A statement on a client that still seems connected can be the cause of
		// the loss, so the scope would not call the failure retryable.
		await diagnostics.waitFor(
			"each client saw the end of its connection",
			async () => connectedClients.size,
			(connected) => connected === 0,
		);
		interruption.end();
		await new Promise((resolve) => setTimeout(resolve, DOWNTIME_MS));
		await postgres.start();
		diagnostics.mark("PostgreSQL started");
		await diagnostics.waitFor("the pool runs a statement", () =>
			pool.query("SELECT 1"),
		);
	}

	/** Each place of the pool gives a connection that works. */
	async function assertPoolIsHealthy() {
		const checkouts = await Promise.allSettled(
			Array.from({ length: POOL_SIZE }, async () => {
				const client = await pool.connect();
				return { client, answer: await answerOf(client) };
			}),
		);
		for (const checkout of checkouts) {
			if (checkout.status === "fulfilled") checkout.value.client.release();
		}
		expect(
			checkouts.map((checkout) =>
				checkout.status === "fulfilled"
					? checkout.value.answer
					: checkout.reason,
			),
		).toEqual(Array.from({ length: POOL_SIZE }, () => "answered"));
		const health = {
			total: pool.totalCount,
			idle: pool.idleCount,
			waiting: pool.waitingCount,
		};
		diagnostics.measured("pool health", health);
		expect(health).toEqual({ total: POOL_SIZE, idle: POOL_SIZE, waiting: 0 });
	}

	it(
		"keeps committed writes, drops the write in flight, and gives one effect for each replayed key",
		async () => {
			const proxy = await openPostgresFaultProxy(postgres.uri);
			const poolBehindProxy = openPool(proxy.poolConfig);
			await addEffectOnce("committed");
			const cut = proxy.loseNextReply("COMMIT", "reset");
			await expect(
				addEffectOnce(
					"committed without a reply",
					undefined,
					new PgTransactionScope(poolBehindProxy),
				),
			).rejects.toMatchObject({ commitOutcome: "unknown" });
			await cut;
			const inFlight = addEffectOnce("in flight", () =>
				interruption.hold("write"),
			).catch((error: unknown) => error);
			await diagnostics.waitFor(
				"the write is in flight",
				async () => interruption.holds("write"),
				Boolean,
			);

			await restart();

			const failure = await inFlight;
			diagnostics.sawError("write in flight", failure);
			expect(failure).toMatchObject({
				code: "PG_CONNECTION_LOST",
				retryable: true,
			});
			expect(await effects()).toEqual([
				"committed",
				"committed without a reply",
			]);

			expect(await addEffectOnce("committed")).toMatchObject({
				replayed: true,
			});
			expect(await addEffectOnce("committed without a reply")).toMatchObject({
				replayed: true,
			});
			expect(await addEffectOnce("in flight")).toMatchObject({
				replayed: false,
			});
			expect(await addEffectOnce("in flight")).toMatchObject({
				replayed: true,
			});
			expect(await effects()).toEqual([
				"committed",
				"committed without a reply",
				"in flight",
			]);
			await assertPoolIsHealthy();
			await poolBehindProxy.end();
			await proxy.close();
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"drains the outbox, the jobs and a due deadline that the restart interrupted",
		async () => {
			const queue = "notes";
			const notes = ["a", "b", "c", "d"].flatMap((aggregateId) =>
				[1, 2, 3].map((version) => ({ aggregateId, version })),
			);
			const nameOf = (note: { aggregateId: string; version: number }) =>
				`${note.aggregateId}${note.version}`;
			const boss = new PgBoss({
				connectionString: postgres.uri,
				connectionTimeoutMillis: 2_000,
				superviseIntervalSeconds: 1,
				monitorIntervalSeconds: 1,
			});
			boss.on("error", (error) => diagnostics.sawError("pg-boss", error));
			await boss.start();
			await boss.createQueue(queue, {
				policy: "key_strict_fifo",
				retryLimit: 10,
				retryDelay: 1,
				// The restart can hit the acknowledgement of a job. pg-boss gives such
				// a job to a worker again only after this time.
				expireInSeconds: 3,
			});

			const outbox = new PgOutbox<NoteWritten>({
				pool,
				claim: { leaseMs: 10_000 },
			});
			await new PgTransactionScope(pool).transactional((tx) =>
				outbox.add(
					notes.map((note) => ({
						event: createDomainEvent("NoteWritten", { text: nameOf(note) }),
						source: { aggregateType: "Note", aggregateId: note.aggregateId },
						position: {
							aggregateVersion: note.version,
							commitSequence: 0,
							commitSize: 1,
						},
					})),
					tx,
				),
			);
			const deadlines = new PgDeadlineStore<string>(fromPgPool(pool));
			await deadlines.schedule({
				processName: "reminder",
				key: "a",
				dueAt: new Date(Date.now() - 1_000),
				payload: "reminder",
			});

			const sink = pgBossSink<NoteWritten>({
				boss,
				queue,
				executor: fromPgPool(pool),
				toMessage: (record) =>
					createIntegrationMessage(record, (event) => ({
						type: "note.written",
						version: 1,
						payload: event.payload,
					})),
			});
			let published = 0;
			let replayedJobs = 0;
			const dispatcher = new OutboxDispatcher<NoteWritten>({
				outbox,
				sink: {
					publish: async (record, context) => {
						published += 1;
						if (published === 6) await interruption.hold("publication");
						await sink.publish(record, context);
					},
				},
				observers: {
					onDispatchError: (error) =>
						diagnostics.sawError("outbox delivery", error),
					onPollError: (error) => diagnostics.sawError("outbox poll", error),
					onDeadLetter: () => diagnostics.mark("outbox dead letter"),
				},
				batchSize: 5,
				deliveryTimeoutMs: 5_000,
				storageTimeoutMs: 2_000,
			});
			const processor = new DeadlineProcessor<string>({
				store: deadlines,
				handler: async ({ payload }) => {
					await addEffectOnce(payload, () => interruption.hold("deadline"));
				},
				observers: {
					onDeliveryError: (error) =>
						diagnostics.sawError("deadline delivery", error),
					onPollError: (error) => diagnostics.sawError("deadline poll", error),
					onDeadLetter: () => diagnostics.mark("deadline dead letter"),
				},
			});
			await boss.work<IntegrationMessageJob>(
				queue,
				{ perJobResults: true, pollingIntervalSeconds: 0.5 },
				integrationMessageJobHandler(async (message) => {
					const { text } = message.payload as { text: string };
					try {
						const { replayed } = await addEffectOnce(text);
						if (replayed) replayedJobs += 1;
						// The effect is durable, and pg-boss does not know it yet.
						await interruption.hold("acknowledgement");
					} catch (error) {
						diagnostics.sawError("job", error);
						throw error;
					}
				}),
			);
			const shutdown = new AbortController();
			const loops = [
				dispatcher.run(shutdown.signal),
				processor.run(shutdown.signal),
			];

			try {
				await diagnostics.waitFor(
					"a publication, a deadline and an acknowledgement are in flight",
					async () =>
						interruption.holds("publication", "deadline", "acknowledgement"),
					Boolean,
				);
				diagnostics.measured("published before the kill", published - 1);
				await restart();

				const expected = [...notes.map(nameOf), "reminder"].sort();
				await diagnostics.waitFor(
					"each effect exists",
					effects,
					(names) => new Set(names).size === expected.length,
				);
				const jobs = await diagnostics.waitFor(
					"each job completed",
					() => boss.findJobs(queue),
					(found) =>
						found.length === notes.length &&
						found.every(({ state }) => state === "completed"),
				);
				await diagnostics.waitFor(
					"the outbox and the deadlines are empty",
					async () => [
						...(
							await pool.query(
								"SELECT event_id FROM ddd_kit_outbox WHERE status <> 'dispatched'",
							)
						).rows,
						...(await deadlines.due(new Date(), 10)),
					],
					(backlog) => backlog.length === 0,
				);

				const names = await effects();
				expect([...names].sort()).toEqual(expected);
				for (const aggregateId of new Set(notes.map((n) => n.aggregateId))) {
					expect(names.filter((name) => name.startsWith(aggregateId))).toEqual(
						[1, 2, 3].map((version) => `${aggregateId}${version}`),
					);
				}
				expect(replayedJobs).toBe(1);
				expect(await outbox.deadLetters()).toEqual([]);
				expect(await deadlines.deadLetters()).toEqual([]);
				diagnostics.measured(
					"highest job retry count",
					Math.max(...jobs.map(({ retryCount }) => retryCount)),
				);
				diagnostics.measured(
					"outbox attempts and postponements",
					(
						await pool.query(
							"SELECT max(attempts) AS attempts, max(postponements) AS postponements FROM ddd_kit_outbox",
						)
					).rows[0],
				);
			} finally {
				interruption.end();
				shutdown.abort();
				await Promise.all(loops);
				await boss.stop({ graceful: false });
			}
			await assertPoolIsHealthy();
		},
		TEST_TIMEOUT_MS,
	);
});

/** A statement that fails is a value, so the caller can release the client. */
const answerOf = (client: PoolClient): Promise<unknown> =>
	client.query("SELECT 1").then(
		() => "answered",
		(error: unknown) => error,
	);

/** Holds the first work of each name until the restart interrupted it. */
class Interruption {
	private readonly held = new Set<string>();
	private release: () => void = () => {};
	private readonly ended = new Promise<void>((resolve) => {
		this.release = resolve;
	});

	async hold(name: string): Promise<void> {
		if (this.held.has(name)) return;
		this.held.add(name);
		await this.ended;
	}

	holds(...names: string[]): boolean {
		return names.every((name) => this.held.has(name));
	}

	end(): void {
		this.release();
	}
}
