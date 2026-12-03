import {
	type AggregateIdentity,
	createDomainEvent,
	createDomainEventFactory,
	type DomainEvent,
	type DurableCommandMessage,
	EventSourcedAggregate,
	type Id,
	type PublishedCommand,
	routeEventsToCommandOutbox,
	stampPendingEvents,
	type TransactionScope,
	type UnstampedDomainEventOf,
	withCommit,
} from "@shirudo/ddd-kit";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { PgEventStore } from "../../src/pg-event-store";
import type { PgQueryExecutor } from "../../src/pg-query-executor";
import { PgTransactionScope } from "../../src/pg-transaction-scope";
import { type IsolatedSchema, openIsolatedSchema } from "../isolated-schema";
import {
	type CommandMessageJob,
	pgBossCommandOutbox,
} from "./pg-boss-command-outbox";
import { type RunningPgBoss, startPgBoss } from "./running-pg-boss";

type CheckoutStartedAwaitingPayment = DomainEvent<
	"CheckoutStartedAwaitingPayment",
	{ orderId: string; amountMinor: number }
>;
type RequestPayment = PublishedCommand<
	"RequestPayment",
	{ orderId: string; amountMinor: number }
>;

type CheckoutId = Id<"CheckoutId">;
type CheckoutState = { readonly step: "new" | "awaiting payment" };

const checkoutStream = (orderId: string): AggregateIdentity => ({
	aggregateType: "Checkout",
	aggregateId: orderId,
});

/** The process manager of the tests. Its one decision asks for a payment. */
class Checkout extends EventSourcedAggregate<
	CheckoutState,
	CheckoutId,
	CheckoutStartedAwaitingPayment
> {
	protected readonly aggregateType = "Checkout";

	static start(orderId: string, amountMinor: number): Checkout {
		const checkout = new Checkout(orderId as CheckoutId, { step: "new" });
		checkout.apply(
			checkout.createEvent("CheckoutStartedAwaitingPayment", {
				orderId,
				amountMinor,
			}),
		);
		return checkout;
	}

	protected readonly folds = {
		CheckoutStartedAwaitingPayment: (
			_state: CheckoutState,
			_event: UnstampedDomainEventOf<CheckoutStartedAwaitingPayment>,
		): CheckoutState => ({ step: "awaiting payment" }),
	};
}

const requestPaymentFor = (event: CheckoutStartedAwaitingPayment) => [
	{
		destination: "payment-commands",
		command: {
			type: "RequestPayment",
			version: 1,
			payload: event.payload,
		} satisfies RequestPayment,
	},
];

const ROLLBACK = new Error("the test asked for a rollback");

describe("pgBossCommandOutbox", () => {
	let running: RunningPgBoss;
	let database: IsolatedSchema;
	let scope: PgTransactionScope;

	beforeEach(async () => {
		running = await startPgBoss();
		await running.boss.createQueue("payment-commands");
		database = await openIsolatedSchema();
		await database.applySql("event-stream.sql");
		scope = new PgTransactionScope(database.pool);
	});

	afterEach(async () => {
		await running.teardown();
		await database.teardown();
	});

	const commandWriter = () =>
		routeEventsToCommandOutbox(
			pgBossCommandOutbox<RequestPayment>(running.boss),
			requestPaymentFor,
		);

	/** The saga step of the tests: it starts a checkout and asks for the payment. */
	const startCheckout = (
		orderId: string,
		transaction: TransactionScope<PgQueryExecutor> = scope,
	) =>
		withCommit(
			{ scope: transaction, outbox: commandWriter() },
			async (tx, registration) => {
				const checkout = Checkout.start(orderId, 4_200);
				const facts = stampPendingEvents(checkout, createDomainEventFactory());

				await new PgEventStore<CheckoutStartedAwaitingPayment>(tx).append(
					checkoutStream(orderId),
					facts,
					{ expectedVersion: 0 },
				);
				registration.registerSaved(checkout);
			},
		);

	/** A scope that rolls back after the step and the command outbox wrote. */
	const rollingBack: TransactionScope<PgQueryExecutor> = {
		transactional: (work) =>
			scope.transactional(async (tx) => {
				await work(tx);
				throw ROLLBACK;
			}),
	};

	const storedFacts = async () =>
		(
			await database.pool.query(
				"SELECT count(*)::int AS count FROM ddd_kit_event_stream",
			)
		).rows[0].count;

	const commandJobs = () =>
		running.boss.findJobs<CommandMessageJob<RequestPayment>>(
			"payment-commands",
		);

	it("gives a worker the command of a saga step that committed", async () => {
		const received: DurableCommandMessage<RequestPayment>[] = [];
		await running.boss.work<CommandMessageJob<RequestPayment>>(
			"payment-commands",
			{ pollingIntervalSeconds: 0.5 },
			async (jobs) => {
				received.push(...jobs.map((job) => job.data.message));
			},
		);

		await startCheckout("order-1");

		await expect.poll(() => received, { timeout: 4_000 }).toHaveLength(1);
		expect(received).toMatchObject([
			{
				destination: "payment-commands",
				command: {
					type: "RequestPayment",
					version: 1,
					payload: { orderId: "order-1", amountMinor: 4_200 },
				},
			},
		]);
		expect(await storedFacts()).toBe(1);
	});

	it("shows the command to a worker at the commit of the step, and not before", async () => {
		let jobsBeforeTheCommit: unknown[] | undefined;
		const observing: TransactionScope<PgQueryExecutor> = {
			transactional: (work) =>
				scope.transactional(async (tx) => {
					const result = await work(tx);
					jobsBeforeTheCommit = await commandJobs();
					return result;
				}),
		};

		await startCheckout("order-1", observing);

		expect(jobsBeforeTheCommit).toEqual([]);
		expect(await commandJobs()).toHaveLength(1);
	});

	it("sends no command when the saga step rolls back", async () => {
		const step = startCheckout("order-1", rollingBack);

		await expect(step).rejects.toBe(ROLLBACK);
		expect(await commandJobs()).toEqual([]);
		expect(await storedFacts()).toBe(0);
	});

	it("holds each command one time when a commit hands the same process fact over again", async () => {
		const fact = {
			event: createDomainEvent("CheckoutStartedAwaitingPayment", {
				orderId: "order-1",
				amountMinor: 4_200,
			}),
			source: checkoutStream("order-1"),
			position: { aggregateVersion: 1, commitSequence: 0, commitSize: 1 },
		};
		await scope.transactional((tx) => commandWriter().add([fact], tx));

		await scope.transactional((tx) => commandWriter().add([fact], tx));

		const jobs = await commandJobs();
		expect(jobs.map((job) => job.data.message.messageId)).toEqual([
			`${fact.event.eventId}:command:0`,
		]);
	});

	it("rolls the saga step back when the queue of the destination does not exist", async () => {
		await running.boss.deleteQueue("payment-commands");

		const step = startCheckout("order-1");

		await expect(step).rejects.toMatchObject({
			code: "PGBOSS_QUEUE_NOT_FOUND",
		});
		expect(await storedFacts()).toBe(0);
	});
});
