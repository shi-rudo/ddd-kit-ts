import { describe, expect, it } from "vite-plus/test";
import {
	CommitError,
	ConcurrencyConflictError,
	createDomainEvent,
	DeadlineProcessor,
	type DomainEvent,
	OutboxDispatcher,
	RollbackError,
} from "../../src/index";
import { InMemoryDeadlineStore, InMemoryOutbox } from "../../src/testing/index";

type Shipped = DomainEvent<"Shipped", { readonly orderId: string }>;

const DUE_AT = new Date("2026-01-01T00:00:00.000Z");
const NOW = new Date("2026-01-01T00:01:00.000Z");
const AFTER_THE_REDELIVERY_DELAY = new Date("2026-01-01T01:01:00.000Z");

const staleVersion = () =>
	new ConcurrencyConflictError({
		reason: "stale_version",
		identity: { aggregateType: "Order", aggregateId: "o-1" },
		expectedVersion: 1,
		actualVersion: 2,
	});

const commitThatDidNotCommit = () =>
	new CommitError(staleVersion(), "not-committed");

const rollbackAfterAConflict = () =>
	new RollbackError(staleVersion(), new Error("ROLLBACK failed"));

const failedUnitsOfWork = [
	["a commit that did not commit", commitThatDidNotCommit],
	["a failed rollback", rollbackAfterAConflict],
] as const;

const connectionReset = () =>
	Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });

const unitsOfWorkWithALostConnection = [
	[
		"a commit with an unknown outcome",
		() => new CommitError(connectionReset(), "unknown"),
	],
	[
		"a commit that did not commit",
		() => new CommitError(connectionReset(), "not-committed"),
	],
	[
		"a failed rollback",
		() => new RollbackError(connectionReset(), new Error("ROLLBACK failed")),
	],
] as const;

async function outboxWithOneRecord(options: {
	readonly maxDeliveryAttempts: number;
	readonly clock?: () => Date;
}): Promise<InMemoryOutbox<Shipped>> {
	const outbox = new InMemoryOutbox<Shipped>(options);
	await outbox.add([
		{
			event: createDomainEvent(
				"Shipped",
				{ orderId: "o-1" },
				{ aggregateType: "Order", aggregateId: "o-1" },
			) as Shipped,
			source: { aggregateType: "Order", aggregateId: "o-1" },
			position: { aggregateVersion: 1, commitSequence: 0, commitSize: 1 },
		},
	]);
	return outbox;
}

describe("a unit of work that fails with a retryable cause inside a delivery", () => {
	it.each(failedUnitsOfWork)(
		"leaves the outbox record pending after %s in the sink",
		async (_case, failedUnitOfWork) => {
			const outbox = await outboxWithOneRecord({ maxDeliveryAttempts: 1 });
			const assessments: unknown[] = [];
			const dispatcher = new OutboxDispatcher({
				outbox,
				sink: {
					publish: async () => {
						throw failedUnitOfWork();
					},
				},
				redeliveryDelayMs: 0,
				observers: {
					onDispatchError: (_error, _record, assessment) =>
						assessments.push(assessment),
					onPollError: () => {},
					onDeadLetter: () => {},
				},
			});

			await dispatcher.drainOnce();

			expect(assessments).toEqual([
				{ kind: "transient" },
				{ kind: "transient" },
			]);
			expect(await outbox.getPending()).toHaveLength(1);
			expect(await outbox.deadLetters()).toEqual([]);
		},
	);

	it.each(failedUnitsOfWork)(
		"counts no attempt of the deadline after %s in the handler",
		async (_case, failedUnitOfWork) => {
			const store = new InMemoryDeadlineStore<{ readonly orderId: string }>({
				maxDeliveryAttempts: 1,
			});
			await store.schedule({
				processName: "payment-timeout",
				key: "o-1",
				dueAt: DUE_AT,
				payload: { orderId: "o-1" },
			});
			const assessments: unknown[] = [];
			const processor = new DeadlineProcessor({
				store,
				clock: () => NOW,
				handler: async () => {
					throw failedUnitOfWork();
				},
				observers: {
					onDeliveryError: (_error, _deadline, assessment) =>
						assessments.push(assessment),
					onPollError: () => {},
					onDeadLetter: () => {},
				},
			});

			await processor.drainOnce();

			expect(assessments).toEqual([{ kind: "transient" }]);
			expect(await store.deadLetters()).toEqual([]);
		},
	);
});

describe("a unit of work that loses its connection inside a delivery", () => {
	it.each(unitsOfWorkWithALostConnection)(
		"counts one attempt of the outbox record after %s in the sink, and the record stays pending below the ceiling",
		async (_case, failedUnitOfWork) => {
			let now = NOW;
			const outbox = await outboxWithOneRecord({
				maxDeliveryAttempts: 2,
				clock: () => now,
			});
			const assessments: unknown[] = [];
			const dispatcher = new OutboxDispatcher({
				outbox,
				sink: {
					publish: async () => {
						throw failedUnitOfWork();
					},
				},
				observers: {
					onDispatchError: (_error, _record, assessment) =>
						assessments.push(assessment),
					onPollError: () => {},
					onDeadLetter: () => {},
				},
			});

			await dispatcher.drainOnce();

			expect(assessments).toEqual([{ kind: "unknown" }]);
			expect(await outbox.deadLetters()).toEqual([]);
			now = AFTER_THE_REDELIVERY_DELAY;
			expect(await outbox.getPending()).toMatchObject([{ attempts: 1 }]);
		},
	);

	it.each(unitsOfWorkWithALostConnection)(
		"counts one attempt of the deadline after %s in the handler, and the deadline stays pending below the ceiling",
		async (_case, failedUnitOfWork) => {
			const store = new InMemoryDeadlineStore<{ readonly orderId: string }>({
				maxDeliveryAttempts: 2,
			});
			await store.schedule({
				processName: "payment-timeout",
				key: "o-1",
				dueAt: DUE_AT,
				payload: { orderId: "o-1" },
			});
			const assessments: unknown[] = [];
			const processor = new DeadlineProcessor({
				store,
				clock: () => NOW,
				handler: async () => {
					throw failedUnitOfWork();
				},
				observers: {
					onDeliveryError: (_error, _deadline, assessment) =>
						assessments.push(assessment),
					onPollError: () => {},
					onDeadLetter: () => {},
				},
			});

			await processor.drainOnce();

			expect(assessments).toEqual([{ kind: "unknown" }]);
			expect(await store.deadLetters()).toEqual([]);
			expect(await store.due(AFTER_THE_REDELIVERY_DELAY, 10)).toMatchObject([
				{ attempts: 1 },
			]);
		},
	);
});
