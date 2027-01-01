import {
	type AnyDomainEvent,
	classifyDeliveryFailure,
	createDomainEvent,
	createIntegrationMessage,
	DeadlineProcessor,
	encodeIntegrationMessage,
	OutboxDispatcher,
	outboxWriterAcceptingEventLoss,
	withIdempotentCommit,
} from "@shirudo/ddd-kit";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { PgDeadlineStore } from "../src/pg-deadline-store";
import type { PgEventCodec } from "../src/pg-event-codec";
import { PgIdempotencyStore } from "../src/pg-idempotency-store";
import { PgOutbox } from "../src/pg-outbox";
import { fromPgPool } from "../src/pg-pool-executor";
import { PgTransactionScope } from "../src/pg-transaction-scope";
import { type IsolatedSchema, openIsolatedSchema } from "./isolated-schema";
import { integrationMessageJobHandler } from "./pg-boss/integration-message-job-handler";
import type { IntegrationMessageJob } from "./pg-boss/pg-boss-sink";
import { type RunningPgBoss, startPgBoss } from "./pg-boss/running-pg-boss";

/** Version 1 of the payload has a number. Version 2 adds the currency. */
type Total = { readonly amount: number; readonly currency: string };

class UnsupportedVersionError extends Error {
	constructor(version: number) {
		super(`this application does not know version ${version}`);
	}
}

interface Application {
	/** Reads the payload of a schema version that the application knows. */
	readTotal(version: number, payload: unknown): Total;
}

const older: Application = {
	readTotal: (version, payload) => {
		if (version !== 1) throw new UnsupportedVersionError(version);
		return { amount: (payload as { total: number }).total, currency: "EUR" };
	},
};

const newer: Application = {
	readTotal: (version, payload) =>
		version === 2 ? (payload as Total) : older.readTotal(version, payload),
};

const payloadOf = (
	version: 1 | 2,
	amount: number,
): { readonly [field: string]: string | number } =>
	version === 1 ? { total: amount } : { amount, currency: "USD" };

describe("an older and a newer application on one database", {
	timeout: 60_000,
}, () => {
	let database: IsolatedSchema;
	let scope: PgTransactionScope;

	beforeEach(async () => {
		database = await openIsolatedSchema();
		for (const file of ["idempotency.sql", "outbox.sql", "deadline.sql"]) {
			await database.applySql(file);
		}
		// No unique key: a second effect must be visible.
		await database.pool.query(
			"CREATE TABLE effect (position bigserial PRIMARY KEY, text text NOT NULL)",
		);
		scope = new PgTransactionScope(database.pool);
	});
	afterEach(() => database.teardown());

	/** Commits the effect of a delivery one time for each key. */
	async function applyOnce(key: string, total: Total): Promise<void> {
		await withIdempotentCommit(
			{
				scope,
				outbox: outboxWriterAcceptingEventLoss(),
				idempotency: new PgIdempotencyStore(),
			},
			{ key, fingerprint: key },
			async (tx) => {
				await tx.query("INSERT INTO effect (text) VALUES ($1)", [
					`${key} ${total.amount} ${total.currency}`,
				]);
			},
		);
	}

	const effects = async (): Promise<string[]> =>
		(
			await database.pool.query("SELECT text FROM effect ORDER BY position")
		).rows.map(({ text }) => text);

	const effectsOf = async (source: string): Promise<string[]> =>
		(await effects()).filter((text) => text.startsWith(source));

	describe("the outbox", () => {
		const outboxOf = (
			{ readTotal }: Application,
			onUndecodableEvent: (error: unknown) => void = () => {},
		) => {
			const codec: PgEventCodec<AnyDomainEvent> = {
				encode: (event) => event,
				decode: (stored) => ({
					...stored,
					schemaVersion: 2,
					payload: readTotal(stored.schemaVersion, stored.payload),
				}),
			};
			return new PgOutbox<AnyDomainEvent>({
				pool: database.pool,
				claim: { leaseMs: 120_000 },
				codec,
				onUndecodableEvent,
			});
		};

		function dispatcherOf(application: Application) {
			const undecodable: unknown[] = [];
			const dispatcher = new OutboxDispatcher<AnyDomainEvent>({
				outbox: outboxOf(application, (error) => undecodable.push(error)),
				sink: {
					publish: ({ event }) =>
						applyOnce(event.eventId, event.payload as Total),
				},
				observers: {
					onPollError: () => {},
					onDispatchError: () => {},
					onDeadLetter: () => {},
				},
			});
			return { dispatcher, undecodable };
		}

		/** Stores one event for each `[source, aggregate version, schema version]`. */
		const store = (
			...events: readonly (readonly [string, number, 1 | 2])[]
		): Promise<void> =>
			scope.transactional((tx) =>
				outboxOf(newer).add(
					events.map(([aggregateId, aggregateVersion, schemaVersion]) => ({
						event: createDomainEvent(
							"OrderPlaced",
							payloadOf(schemaVersion, aggregateVersion),
							{ eventId: `${aggregateId}-${aggregateVersion}`, schemaVersion },
						) as AnyDomainEvent,
						source: { aggregateType: "Order", aggregateId },
						position: { aggregateVersion, commitSequence: 0, commitSize: 1 },
					})),
					tx,
				),
			);

		it("gives a newer dispatcher the older events", async () => {
			await store(["a", 1, 1], ["a", 2, 2]);

			await dispatcherOf(newer).dispatcher.drainOnce();

			expect(await effects()).toEqual(["a-1 1 EUR", "a-2 2 USD"]);
		});

		it("holds back only the source of an event that the older dispatcher cannot read, and counts no attempt", async () => {
			await store(["a", 1, 2], ["b", 1, 1], ["a", 2, 1], ["b", 2, 1]);
			const { dispatcher, undecodable } = dispatcherOf(older);

			await dispatcher.drainOnce();

			expect(undecodable).toContainEqual(
				expect.objectContaining({
					code: "PG_EVENT_DECODE_FAILED",
					eventId: "a-1",
					schemaVersion: 2,
				}),
			);
			expect(await effects()).toEqual(["b-1 1 EUR", "b-2 2 EUR"]);
			expect(
				(await outboxOf(newer).getPending()).map(({ dispatchId, attempts }) => [
					dispatchId,
					attempts,
				]),
			).toEqual([
				["a-1", 0],
				["a-2", 0],
			]);
		});

		it("continues for each source, in order and with one effect, when a newer dispatcher joins the older one", async () => {
			await store(["a", 1, 1], ["a", 2, 2], ["a", 3, 1], ["b", 1, 1]);
			const stop = new AbortController();
			const running = [older, newer].map((application) =>
				dispatcherOf(application).dispatcher.run(stop.signal),
			);

			await expect.poll(effects, { timeout: 10_000 }).toHaveLength(4);
			await store(["a", 4, 2], ["b", 2, 1]);
			await expect.poll(effects, { timeout: 10_000 }).toHaveLength(6);
			stop.abort();
			await Promise.all(running);

			expect(await effectsOf("a")).toEqual([
				"a-1 1 EUR",
				"a-2 2 USD",
				"a-3 3 EUR",
				"a-4 4 USD",
			]);
			expect(await effectsOf("b")).toEqual(["b-1 1 EUR", "b-2 2 EUR"]);
		});
	});

	describe("a pg-boss consumer", () => {
		let running: RunningPgBoss;

		beforeEach(async () => {
			running = await startPgBoss();
			await running.boss.createQueue("orders-dead");
		});
		afterEach(() => running.teardown());

		const createQueue = (policy: "standard" | "key_strict_fifo") =>
			running.boss.createQueue("orders", {
				policy,
				deadLetter: "orders-dead",
			});

		/** Sends a message and returns its id. */
		async function send(
			aggregateId: string,
			aggregateVersion: number,
			version: 1 | 2,
		): Promise<string> {
			const message = createIntegrationMessage(
				{
					event: createDomainEvent("OrderPlaced", {}),
					source: { aggregateType: "Order", aggregateId },
					position: {
						aggregateVersion,
						commitSequence: 0,
						commitSize: 1,
						previousEventfulAggregateVersion: null,
					},
				},
				() => ({
					type: "order.placed",
					version,
					payload: payloadOf(version, aggregateVersion),
				}),
			);
			const data = { body: encodeIntegrationMessage(message) };
			await running.boss.send("orders", data, {
				id: message.messageId,
				singletonKey: aggregateId,
			});
			return message.messageId;
		}

		const startConsumer = ({ readTotal }: Application) =>
			running.boss.work<IntegrationMessageJob>(
				"orders",
				{ perJobResults: true, pollingIntervalSeconds: 0.5 },
				integrationMessageJobHandler(
					({ source, version, payload, position }) =>
						applyOnce(
							`${source.aggregateId}-${position.aggregateVersion}`,
							readTotal(version, payload),
						),
					(error) =>
						error instanceof UnsupportedVersionError
							? "permanent"
							: classifyDeliveryFailure(error),
				),
			);
		const replaceConsumer = async (application: Application) => {
			await running.boss.offWork("orders");
			await startConsumer(application);
		};
		const deadLetters = () => running.boss.findJobs("orders-dead");

		it("holds back the source of an unreadable message on an ordered queue, and gives one effect in order after the retry and the redrive", async () => {
			await createQueue("key_strict_fifo");
			await startConsumer(older);
			const unreadable = await send("a", 1, 2);
			await send("a", 2, 1);
			await send("b", 1, 1);
			await expect.poll(deadLetters, { timeout: 10_000 }).toHaveLength(1);
			await expect.poll(effects, { timeout: 10_000 }).toEqual(["b-1 1 EUR"]);
			expect(await running.boss.getBlockedKeys("orders")).toEqual(["a"]);

			await replaceConsumer(newer);
			await running.boss.retry("orders", unreadable);

			await expect
				.poll(() => effectsOf("a"), { timeout: 10_000 })
				.toEqual(["a-1 1 USD", "a-2 2 EUR"]);

			// The retry leaves the copy in the dead letter queue.
			expect(await running.boss.redrive("orders-dead")).toBe(1);
			await send("a", 3, 1);
			await expect
				.poll(() => effectsOf("a"), { timeout: 10_000 })
				.toEqual(["a-1 1 USD", "a-2 2 EUR", "a-3 3 EUR"]);
		});

		it("lets the later messages of the source pass on an unordered queue, and gives one effect after the redrive", async () => {
			await createQueue("standard");
			await startConsumer(older);
			await send("a", 1, 2);
			await expect.poll(deadLetters, { timeout: 10_000 }).toHaveLength(1);
			await send("a", 2, 1);
			await expect.poll(effects, { timeout: 10_000 }).toEqual(["a-2 2 EUR"]);

			await replaceConsumer(newer);
			expect(await running.boss.redrive("orders-dead")).toBe(1);

			await expect
				.poll(effects, { timeout: 10_000 })
				.toEqual(["a-2 2 EUR", "a-1 1 USD"]);
			expect(await deadLetters()).toEqual([]);
		});
	});

	describe("the deadlines", () => {
		type Reminder = { readonly version: 1 | 2; readonly total: unknown };

		const deadlines = () =>
			new PgDeadlineStore<Reminder>(fromPgPool(database.pool), {
				maxDeliveryAttempts: 1,
			});
		const schedule = (key: string, version: 1 | 2) =>
			deadlines().schedule({
				processName: "reminder",
				key,
				dueAt: new Date(Date.now() - 1_000),
				payload: { version, total: payloadOf(version, 1) },
			});
		const poll = ({ readTotal }: Application) =>
			new DeadlineProcessor<Reminder>({
				store: deadlines(),
				handler: ({ key, payload }) =>
					applyOnce(key, readTotal(payload.version, payload.total)),
				observers: {
					onPollError: () => {},
					onDeliveryError: () => {},
					onDeadLetter: () => {},
				},
			})
				.drainOnce()
				.catch(() => {});

		it("gives a newer poller the older deadlines", async () => {
			await schedule("a", 1);

			await poll(newer);

			expect(await effects()).toEqual(["a 1 EUR"]);
		});

		it("moves only the unreadable deadline to the dead letters, and gives one effect after it is scheduled again", async () => {
			await schedule("a", 2);
			await schedule("b", 1);

			await poll(older);

			expect(await effects()).toEqual(["b 1 EUR"]);
			const [dead] = await deadlines().deadLetters();
			if (dead === undefined) throw new Error("no dead letter");
			expect(dead).toMatchObject({
				key: "a",
				lastError: expect.stringContaining("does not know version 2"),
			});

			await scope.transactional(async (tx) => {
				const store = new PgDeadlineStore<Reminder>(tx);
				await store.schedule(dead);
				await store.markDelivered([dead.deliveryId]);
			});
			await poll(newer);
			await poll(newer);

			expect(await effects()).toEqual(["b 1 EUR", "a 1 USD"]);
			expect(await deadlines().deadLetters()).toEqual([]);
		});
	});
});
